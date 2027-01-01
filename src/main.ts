// Sandcastle：prep → plan → implement + review → 门槛 → 合并（不能合并的留 PR）
//
// 调度（不分轮）：最多 MAX_PARALLEL 个空位。有空位时做一次「整理 → prep → plan」，把空位补满；每个议题
// 独立跑 build → land，做完马上让出空位并触发下一次调度。有空位但开不了工时每 POLL_INTERVAL_MS 轮询一次
// （人合并了 PR、blocker 关了、去掉了 stuck，都能在下一次轮询开工）；没议题在做、也开不出新议题算一次空转，
// 连续 MAX_ITERATIONS 次空转就结束。设了 SANDCASTLE_ONLY 时空转不立即结束：指定的议题还有没到人手里的
// （等 CI、等 blocker、等 main 修好）就照常计空转，全部等人合并（写明 PR 号）、stuck 或已关闭才结束。
// 指定的议题拆出的子议题自动算进范围（## Split into 清单，孙议题递归，#623），退出判定里已拆分的被选议题用它的后代代替。
// 宿主机上的 git / 标签操作（调度与落地）串行，build 在沙箱里并行。
//
// 每次调度与每个议题：
//   Phase 0 (Prep):  人工给 issue 打上 `Sandcastle` 标签即为「选中」。还没有
//                    `sandcastle:prepped` 的选中议题逐个（串行）跑 prep-ticket（`## Blocked by` 里
//                    还有 open 议题的脚本直接跳过，不开会话）：
//                    够小且指引新鲜 → 打 prepped；太大 → 拆成子议题（子议题继承
//                    `Sandcastle`，父议题去掉）；要人拍板 → 打 sandcastle:stuck（能代拍板的按提示词的「设计决定」自己定）。
//   Phase 1 (Plan):  脚本自己算（不用 agent）：只看 `Sandcastle` + `sandcastle:prepped`、且没有
//                    pr-open / stuck 的议题，排除仍有未关闭 blocker 的议题；剩下的按编号从小到大，
//                    和已选的议题或等人审（pr-open）的议题改同一个文件（指引的 Change 行）就跳过。
//   Phase 2 (Build): 每个议题一个沙箱，从 origin/main 建分支：implementer（每次迭代
//                    都是全新的 Claude 会话）→ reviewer（给出 merge / revise / pr 结论；revise
//                    时把修改意见交给新的 implementer 会话改完再审，最多 REVISE_MAX 次）→
//                    门槛（脚本自己跑 typecheck + 完整测试，失败时让 implementer 修一次）。
//                    最多 MAX_PARALLEL 个并行，每个沙箱用独立的测试库与前缀。
//   Phase 3 (Land):  在宿主机上 push、开 PR（`Closes #n`）。reviewer 说 merge 且门槛通过
//                    → `gh pr merge --rebase`，issue 自动关闭；否则（或配置 autoMerge: false）打 sandcastle:pr-open 等人审。
//                    合并不了（先合并的议题造成冲突，或项目配置的一致性检查没过，如迁移链分叉）时，rebase 到
//                    最新的 origin/main（冲突与迁移交给 agent，prompts/rebase.md），重跑门槛后再合并一次。
//   每次调度开头：等人审的 PR 上有晚于分支最新提交的打回信号（`/sandcastle` 开头的评论或 review，
//                    或别人点的 Request changes）→ 去掉 issue 的 sandcastle:pr-open，这个议题这次
//                    重新进入 plan，implementer 先读 PR 上的意见。
//   外部 PR：别人开的、`Closes` 了 Sandcastle 议题的 PR（分支不是 `sandcastle/` 开头），打回后在它的分支上
//                    接着改：只做普通 push，不 rebase、不合并、不删分支，结果评论在 PR 上留给人合并。
//
// 每个阶段用哪个模型（Claude 订阅或别家的 Anthropic 兼容接口）、撞限额时换哪个：.sandcastle/models.json（models.ts）。
// 标签状态机见 docs/config.md 的「标签」；完整的设计说明见 docs/internal/sandcastle.md。
//
// 随项目变的部分（托管平台、测试隔离、门槛、合并前检查、自动新建议题的文案）都在目标项目的
// .sandcastle/sandcastle.config.ts（profile.ts 的 ProjectProfile）；托管平台的操作都走 Forge（forge.ts）。
//
// Usage（在目标项目根目录）: npx tsx <本仓库>/src/main.ts
//        SANDCASTLE_ONLY=328,329 npx tsx <本仓库>/src/main.ts   只处理这几个议题（试跑、单独补跑；每轮重读 .sandcastle/only.txt，改范围不用重启，#874）
//        SANDCASTLE_BASELINE=1 …（即 sandpipe baseline）   对 origin/main 跑一次完整门槛就退出
//
// Sandcastle: prep → plan → implement + review → gate → merge (PRs that can't merge are left open)
// Scheduling (no rounds): at most MAX_PARALLEL slots. When a slot is free, run one "tidy → prep → plan" pass to fill the slots; each ticket
// runs build → land on its own and frees its slot as soon as it's done, triggering the next pass. With free slots but nothing startable, poll every POLL_INTERVAL_MS
// (a merged PR, a closed blocker or a removed stuck label can start work at the next poll); a pass with nothing running and nothing startable is an idle poll,
// and MAX_ITERATIONS idle polls in a row end the run. With SANDCASTLE_ONLY set, an idle poll doesn't end the run at once:
// while any named ticket can still progress on its own (waiting for CI, a blocker or main to be fixed) idle polls keep counting,
// and the run ends only once every named ticket is awaiting merge (naming its PR), stuck or closed. Children split off a named
// ticket count as named automatically (the ## Split into list, grandchildren recursively, #623), and a named ticket that has
// split gives way to its descendants in the exit decision.
// git / label operations on the host (scheduling and landing) are serialized; builds run in parallel in sandboxes.
// Each pass and each ticket:
//   Phase 0 (Prep):  a human adding the `Sandcastle` label "picks" an issue. Picked tickets without
//                    `sandcastle:prepped` run prep-ticket one at a time (tickets whose `## Blocked by` still has
//                    open tickets are skipped without a session):
//                    small enough with a fresh guide → prepped; too big → split into children (children inherit
//                    `Sandcastle`, the parent loses it); needs a human decision → sandcastle:stuck (decisions the agent may make follow the prompt's "design decisions").
//   Phase 1 (Plan):  computed by the script (no agent): only tickets with `Sandcastle` + `sandcastle:prepped` and without
//                    pr-open / stuck, minus those with open blockers; the rest in ascending number order,
//                    skipping any that change a file (guide Change lines) also changed by an already-picked or pr-open ticket.
//   Phase 2 (Build): one sandbox per ticket, branched from origin/main: implementer (each iteration
//                    is a fresh Claude session) → reviewer (verdict merge / revise / pr; on revise
//                    the requested changes go to a new implementer session and are reviewed again, at most REVISE_MAX times) →
//                    gate (the script runs typecheck + the full suite itself; on failure the implementer gets one fix).
//                    At most MAX_PARALLEL in parallel, each sandbox with its own test databases and prefixes.
//   Phase 3 (Land):  on the host, push and open a PR (`Closes #n`). Reviewer says merge and the gate passes
//                    → `gh pr merge --rebase`, closing the issue; otherwise (or with autoMerge: false) label sandcastle:pr-open for review.
//                    When it can't merge (a conflict from an earlier merge, or the project's integrity check fails, e.g. a forked migration chain), rebase onto
//                    the latest origin/main (conflicts and migrations go to the agent, prompts/rebase.md), rerun the gate and merge again.
//   Start of each pass: a send-back signal on a PR under review newer than the branch's latest commit (a comment or review starting with `/sandcastle`,
//                    or someone else's Request changes) → remove the issue's sandcastle:pr-open; the ticket
//                    re-enters plan and the implementer reads the PR feedback first.
//   External PRs: PRs opened by others that `Closes` a Sandcastle ticket (branch not starting with `sandcastle/`) are continued on their branch after a send-back:
//                    plain pushes only, no rebase, no merge, no branch deletion; results are commented on the PR for a human to merge.
// Which model each phase uses (Claude subscription or another vendor's Anthropic-compatible API) and which to switch to on limits: .sandcastle/models.json (models.ts).
// Label state machine: "Labels" in docs/config.md; the full design notes are in docs/internal/sandcastle.md.
// Project-specific parts (forge, test isolation, gate, pre-merge checks, auto-ticket texts) live in the target project's
// .sandcastle/sandcastle.config.ts (ProjectProfile in profile.ts); all forge operations go through Forge (forge.ts).
// Usage (in the target project's root): npx tsx <this repo>/src/main.ts
//        SANDCASTLE_ONLY=328,329 npx tsx <this repo>/src/main.ts   only these tickets (trial runs, reruns; .sandcastle/only.txt is re-read every pass, scope changes need no restart, #874)
//        SANDCASTLE_BASELINE=1 … (i.e. sandpipe baseline)   run the full gate once against origin/main and exit

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, hostname, loadavg } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as sandcastle from "@ai-hero/sandcastle";
import type { SandboxExecOptions } from "@ai-hero/sandcastle";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import {
  agentFor, AllProfilesLimited, credentialKeysToClear, credentialUniverse, credentialsFingerprint, formatK, ghRepoEnv, missingCredentials, phaseLimitedUntil, readAllUsage, readUsage, recordUsage, reloadModels, runWithProfile, sandboxProviderEnv, sandcastleEnv, sessionPeak, usageMeta, usageTable,
  type AgentRun, type ModelUsageEntry, type Phase, type Profile, type UsageRecord,
} from "./models.ts";
import { BudgetExceeded, daySpend, spendGate } from "./budget.ts";
import { limitWait, recordSkipLine, sleepUntil, untilAfterLimit } from "./limit-wait.ts";
import { createIssueListCache, invalidatingForge } from "./issue-list-cache.ts";
import { createAgentTokenSource } from "./agent-token.ts";
import { LOG_MAX_AGE_DAYS, pruneLogs } from "./log-rotate.ts";
import { blockersOf, changedFiles, childrenParentMismatch, childrenToEndorse, expandOnly, type FlakySighting, type OnlyExpansion, flakyTickets, flakyTriage, idleSummary, lostHeadings, newlySplit, onlyTargets, parentCloseVerdict, prepBrokeBody, prepErrorSummary, prepStuckQuestion, rerunPassedFiles, restoredBody, splitChildren, ticketEstimate, type TicketEstimate } from "./guide.ts";
import { PREP_BRANCH, resetPrepBase } from "./prep-base.ts";
import { prepAlreadyTried, prepTriedSkipLine, type PrepTriedEntry } from "./prep-tried.ts";
import { acceptanceSection, browserSection, checkAcceptanceNotes, pageChangedByReview, replaceGenerated, replaceSection, restSections, sectionOf } from "./pr-body.ts";
import { agentLoginVariants, bodiesBy, type ForgeComment, type ForgeIssue, type ForgePr, type IssueState } from "./forge.ts";
import { humanMergeGateAsHost, mainBrokenBlocker, type MergeFlowDeps, type MergeResult, mergeAfterPush, mergeWhenReady, type RebasePushDeps, pushAfterRebaseMark, sendBacksAsHost } from "./merge-flow.ts";
import { prAutoMergeBlock, prHumanMergeHold } from "./merge-checks.ts";
import { configDir, loadProject } from "./profile.ts";
import { mainDeps } from "./main-deps.ts";
import { inOnlyScope, nextScope, onlyReloadAction, resolveOnlyRoots } from "./only-scope.ts";
import { inheritSplitMilestones } from "./split-milestones.ts";
import {
  acquireRunLock, agentAuthReason, authHitCapped, type AuthHits, authRecovered, capWait, errorLine, exitWhenDone, findContainerfile, GATE_ENV_PREFIX, GateEnvError, gateEnvError, gateEnvReason, GATE_INFRA_PREFIX, GateInfraError, idleProgress, idleStop, onlyStop, onlyTicketNumbers, type OnlyState, imageExists, imageLabel, isAgentIdleTimeout, isGateInfraFailure, imageStaleWarning, logErrorDetail, missingImage, onInterrupt,
  fallbackGateResult, nextAuthHits, podmanProblem, PODMAN_TRANSIENT, prepKeepsUntried, removeOrphanContainers, resourceLimitLine, ResourceLimitError, retryTransient, sandboxGoneLine, serviceDownContainer, runLockPath, SCHEDULE_FAIL_MAX, scheduleFailStep, TRANSIENT, untilAuthRecovered, waitForPodman, worktreeRaceLine,
  implementOutcome, hasTicketChanges, landNoChange, stopTimeoutMs,
} from "./lifecycle.ts";
import { ensureSafeDirectory, GIT_SETUP_TIMEOUT_MS, retryGitSetup, withGitSetupRetry } from "./git-setup-retry.ts";
import { completeReason, completedDespiteLoss, completionTracker, sessionCompleteLine, settledByAgent, trackAgent } from "./session-complete.ts";
import { LEASE_HEARTBEAT_MS, leaseOwner, leaseResource, lockHeldMessage, machineId } from "./lease.ts";
import { lessonKey, recordLesson, type LessonObservationInput } from "./lessons.ts";
import { lessonsPrompt } from "./lessons-prompt.ts";
import { cacheFields, cacheRoot, dropStaged, saveCache, stageCache, swapCommand, withoutCached } from "./dep-cache.ts";
import { CANCEL_REQUESTS_DIR } from "./ops.ts";
import { cacheKey, configFingerprint, hostArch, imageId, installError, installLine, lockfileHash, recordEnv, type EnvRecord } from "./env-fingerprint.ts";
import { messages } from "./i18n.ts";
import { branchCheck, parseMainCheck, sameBranchMainBroken, withBranchCheck, type MainCheckState } from "./main-check.ts";
import { ecsServiceEnv, reachScript, SERVICE_PORTS } from "./services.ts";
import { type NotifyEvent, readNotifyUrl } from "./notify.ts";
import { createMultiNotifier, notifyEnvKeys } from "./notify-targets.ts";
import { dueReminders, policyNotifier, readNotifyState, writeNotifyState } from "./notify-policy.ts";
import { maybeSendDigest } from "./digest.ts";
import { MAX_ACCEPT, PR_ACCEPT_OVER_LIMIT_MARK, formatPrAcceptance, gatherPrAcceptance, prClaimKey, readPrAcceptState, recordAccepted, recordVerdict, type PrAcceptCandidate } from "./pr-accept.ts";
import { gatherTodoInput } from "./todo.ts";
import { redactKnown, redactingForge, redactingNotifier, registerSecret, setRedaction } from "./redact.ts";
import { knownSecrets } from "./report-scan.ts";
import { hostHead, parseReviewed, type ReviewedState, resumeDecision, reviewedComment } from "./resume-state.ts";
import {
  abandonClosedDeliveries, applyRequest, cancelledLocal, controllerExitAt, crashIf, deliveryDecision, deliveryEndComment, deliveryStartComment, endedLocal, interruptForeignDeliveries, listCurrentDeliveries, newDeliveryId,
  parseDeliveries, prDecision, readDeliveryState, saveDeliveryState, type DeliveryOutcome, type DeliveryState, type SlotState,
} from "./delivery-state.ts";
import { markSlotOnStart, queueWithSlot, SlotMarkingSet } from "./slot-state.ts";
import { copyBrowserDir, readRegularFile, SHOT_NAME } from "./browser-copy.ts";
import { buildManifest, localArtifactStore, resumeMergeVerdict, sha256File, verifyManifest } from "./artifacts.ts";
import { loadOrCreateKey, signBytes, signingKeyDir } from "./signing.ts";
import { entersPrep, heldByLabel, pruneSkips, skipOnce } from "./skip-log.ts";
import { s3Mirror } from "./artifact-mirror.ts";
import { appendEvent, classifyFailure, deliveryAgeMs, failureEventFor, failureRecorded, type FailureClass, gateFailureEvidence, landLeaveEvent, mergeFailureClass, readEvents, REASON, recordFailedChecks, withMergeEvents } from "./events.ts";
// 时间线的开工时刻与日志观测（#1200）：deliveryStartMs / readTimelineInput 是纯读取，console/ 不回导入 main.ts，无环。
// The timeline's start moment and log observations (#1200): deliveryStartMs / readTimelineInput are pure reads, and
// console/ never imports main.ts back, so no cycle.
import { deliveryStartMs, readTimelineInput } from "./console/timeline.ts";
import { writeBoardForgePass } from "./board-forge.ts";
import { landPosted, landOnceMark, postLandOnce } from "./land-once.ts";
import { appendMerge, collectMetrics, writeMetrics } from "./metrics.ts";
import { scanReverts } from "./reverts.ts";
import { carrySince, judgeQueue, markLimit, queueRecorder, refreshRunning, writeQueueSnapshot, writeSnapshotsSeparately, type QueueReason, type QueueSnapshot } from "./queue-snapshot.ts";
import { adoptCheckpoint, diffNamesCommand, ensureTargetBranch, mergeTreeProbe, resetStaleBranch, syncTargetBranch } from "./ticket-branch.ts";
import { mainBrokenHolding, mainBrokenTarget, mergeBlock, resolveTargetBranch } from "./target-branch.ts";
import { shouldOpenSyncConflict, syncConflictMarker } from "./sync-conflict.ts";
import { blockerLanded, gitIsAncestor, pickBlockerPr } from "./blocker-branch.ts";
import { dropTempMerge, restoreClaudeFromBase, tempMerge, type TempMergeRun } from "./accept-merge.ts";
import { REMEDY_DIFF_CMD, remedyComment, remedyPushArgs, runConflictRemedy, sessionMintsToken, shouldRemedy, tokenlessCredentials, type RemedyDeps } from "./accept-remedy.ts";
import { acceptPublishBody, acceptReportPath, acceptShotsBody, acceptShotsHint, acceptSlotsTaken, claimBackedOff, CLAIM_BACKOFF_AFTER, CLAIM_BACKOFF_PASSES, pickClaimedCandidate, recordClaim, runAcceptOnce, runAudit, staleStreak, STALE_SKIP_AFTER, triedComboKey, type AcceptContextInput, type ClaimBackoffState, type RunAcceptOutcome } from "./accept-session.ts";
import { clockHHMM, dayCapAlert, diskAlert, diskAlertText, earliestReset, idleAlert, quotaAlert, quotaLow, quotaLowAfterReadFail, scheduleFailAlert, transientAlert, IDLE_ALERT_N, TRANSIENT_ALERT_N } from "./alerts.ts";
import { fixDiffCmd, needsReReview, type ReReview, rebaseDiffCmd, rebaseNeedsReReview, reReviewVerdict, reReviewWithHeads, tagged } from "./re-review.ts";
import { gatherTicketContext } from "./review-context.ts";
import { decidedBlocks, decidedComment } from "./review-decided.ts";
import { acceptGateEnv, acceptSandboxEnv, duration, flakyTicketsLine, gateDoneLine, gateEnv, gateEnvLine, gateInfraLine, gateResourceLine, gateResultLine, gateTokenDroppedLine, guardRefusedLine, startGateProgress } from "./gate-progress.ts";
import { gateResultRel, readGateResult, reviseGateExit, strictGatePass, unverifiedHold, wrapGate, type GateUnverifiedPass } from "./gate-result.ts";
import { createGateQueue, type GatePriority } from "./gate-queue.ts";
import { handoffFile, handoffWriteCommand, pickHandoff, HANDOFF_FILE } from "./handoff.ts";
import { setTermLanguage, t, termLanguage } from "./term.ts";
import { loadProjectDoc, projectDocPath, projectDocWatcher, renderPrompts } from "./project-doc.ts";
import {
  type AcceptBrowser, type BrowserCheck, browserProblems, browserSetupWarning, browserStale, browserVerdict, pageFiles, rebasePageHits, ticketHasBrowserCheck,
} from "./browser-gate.ts";
import { allowedSection, grantedProtected, protectedBlock, protectedHits, splitAllowed } from "./protected-paths.ts";
import { isPageTicket, revisePagesHit, verifyBlocksMerge, verifyFailures } from "./verify.ts";
import { failuresAction, gateFailedItems, prLink, protectedAction, rerunAction } from "./leave-action.ts";
import { branchUrlFromIssueUrl, stuckAction } from "./stuck-action.ts";
import { createTrust, labelActorOk, needsHold } from "./trust.ts";
import { blockingCapabilities, checkCapabilities, formatBlocking } from "./sandbox/capabilities.ts";
import { ecsInfoOf } from "./sandbox/ecs.ts";
import { passesIssue } from "./sandbox-issue.ts";
import { blankedTokenEnv, gateCredentialKeys, phaseCredentials } from "./sandbox/credentials.ts";
import { pullOutputs } from "./sandbox/outputs.ts";
import { asStage, guardSandbox, raceSignal, RunTimeout, timeoutScope } from "./sandbox/deadline.ts";
import { trackContainer } from "./sandbox/podman.ts";
import { createTenants, dropTenants, ensureServices, execStdin, foreignServiceContainers, foreignServiceError, hasDeclaredServices, listServiceContainers, podmanRun, repoHash6, staleServiceContainers, type RunningServices, type Tenant } from "./sandbox/services.ts";
import { detectProject } from "./detect.ts";
import { e2eGateWarning } from "./doctor.ts";
import { containerStorePath, diskProblems, machineAwareStatfs, preflightProblems, probeTcp, servicesProblem, type DiskResult } from "./preflight.ts";
import { manual } from "./onboard.ts";
import { attempt, envPrefix, gateCredentialCommand, gatedShellCommand, gitFailureText, gitRemote, gitRemoteOrThrow, pushWithLease, pushWithLeaseOrThrow, sh, shellQuote, trySh } from "./shell.ts";
import { isAfterMainFix, keepWaitingMainOnQuota, labelsToRemoveOnLeave, labelsToRemoveOnQuotaCancel, removeWaitingMainAfterResume, resumableWaitingMain, shouldRemovePrOpenOnResume, type ResumeOutcome } from "./waiting-main.ts";
import { checkScope, listedInScope, rawScope, resolveScope, scopeLine } from "./scope.ts";
import { claimDecision, claimMarker, claimant, claimTtlMs, duplicatesToClose, releaseMarker, takenOver } from "./claim.ts";
import { closeAfterMerge, closedGuard, clearClosedLabels, createClosedThisRun, isClosedNow } from "./closed-this-run.ts";
import { reopenCandidates, splitPicked } from "./issue-lists.ts";
import { isForgeQuota, quotaBackoffMs, quotaStep, SCHEDULE_QUOTA_FAIL_MAX, schedulePassQuota, sweepDue, untilForgeQuota } from "./schedule-quota.ts";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const project = await mainDeps.loadProject();
/** 写到平台上的文字（PR、评论、自动开的议题）按项目语言。 / Text written to the forge (PRs, comments, auto-opened tickets) follows the project's language. */
const M = messages(project.language);
// 终端输出也跟项目语言（设了 SANDPIPE_LANG 时以它为准） / Terminal output follows the project's language too (SANDPIPE_LANG wins when set)
setTermLanguage(project.language);
// 产物 S3 镜像（S12a，#326）：不配 artifacts.s3 时整个是 undefined，一次 aws 命令都不会跑。
// The artifact S3 mirror (S12a, #326): without artifacts.s3 it's undefined throughout and no aws command ever runs.
const s3Config = project.artifacts?.s3;
const artifactMirror = s3Config ? s3Mirror(process.cwd(), s3Config) : undefined;
// S01b（#230）：enforce 下配了落实不了（不支持 / 未验证）的运行策略，就在这里拒绝启动——
// 必须早于读 agentApp 私钥、调 gh、拿宿主机锁和清理孤儿容器（cli 的 crashed 通知只取 formatBlocking 的第一行）。
// S01b (#230): under enforce, run-policy items that can't be honored (unsupported / unverified) refuse to start here,
// before the agentApp private key is read, gh is called, the run lock is taken or orphan containers are cleaned
// (the cli's crashed notification takes only formatBlocking's first line).
const blockingRunPolicy = blockingCapabilities(
  project.runPolicy,
  // #510：带 ecs 标记的沙箱（ECS）按任务定义判 cpus / memoryMb；声明的服务名进 isolation.services 一项（配置加载自
  // #543 放行、辅助容器自 #544 起接进任务定义——同任务辅助容器共享 localhost，ADR 0011 经 #543 修订的 ECS 例外；
  // src/sandbox/capabilities.ts 对这条判 implemented，enforce 不拦）。
  // #510: a sandbox carrying the ecs marker (ECS) judges cpus / memoryMb against the task definition; declared
  // service names go into the isolation.services row (config load allows them under ECS since #543 and the sidecars
  // have been in the task definition since #544 — same-task sidecars sharing localhost, ADR 0011's ECS exception as
  // revised by #543; src/sandbox/capabilities.ts judges the row implemented, so enforce doesn't block it).
  checkCapabilities(project.runPolicy, {
    customSandbox: project.customSandbox,
    agentIdleTimeoutS: project.agentIdleTimeoutS,
    ecs: ecsInfoOf(project.sandbox),
    services: Object.keys(project.isolation.services ?? {}),
  }),
);
if (blockingRunPolicy.length > 0) {
  // enforce 拒绝启动记一条失败事件（S09b，#274）：发生在模块顶层、还没有议题号，root 落在 process.cwd()；
  // 此时统一脱敏还没设置，appendEvent 自己会过 redactKnown。事件是观测数据，先写再抛。
  // The enforce start refusal appends one failure event (S09b, #274): it happens at module top level with no ticket yet,
  // rooted at process.cwd(); unified redaction isn't set up yet, and appendEvent itself runs redactKnown. The event is observational: write it, then throw.
  appendEvent(failureEventFor(new Error(formatBlocking(blockingRunPolicy)), { phase: "start", class: "policy", notify: "crashed" }));
  throw new Error(formatBlocking(blockingRunPolicy));
}
// S05a（#236）：统一脱敏出口。已知敏感值——.sandcastle/.env 里有值的各项、通知 webhook URL（agentApp 现签的
// token 在每个会话拿到时登记）——先登记进 redact.ts，之后写到平台、通知和异常出口的文字都过 redactKnown；
// redactOutput: false 时全部原样输出（#208 的回滚开关）。
// S05a (#236): one redaction exit. Known secrets — the valued entries in .sandcastle/.env and the notification webhook
// URL (the agentApp's freshly minted token registers per session) — go into redact.ts first; text reaching the forge,
// notifications or error outputs then passes redactKnown. With redactOutput: false everything goes out verbatim
// (#208's rollback switch).
const notifyUrl = readNotifyUrl(project.notify.env);
// 多目标推送（#1013）：逐个目标读 URL 和飞书签名密钥（同一个 readNotifyUrl：.env 为空时取宿主机同名变量）。
// .env 里有值的键上面 sandcastleEnv 那行已登记，宿主机 env 兜底读到的值这里单独登记——每个值都 registerSecret。
// Multi-target push (#1013): read each target's URL and Feishu signing secret (the same readNotifyUrl: an empty .env
// value falls back to the same-named host variable). Keys with a value in .env are registered by the sandcastleEnv loop
// above; values read from the host env as the fallback register here — every value goes through registerSecret.
const notifyTargets = project.notify.targets.map((target) => ({
  target,
  url: readNotifyUrl(target.env),
  secret: target.secretEnv !== undefined ? readNotifyUrl(target.secretEnv) : undefined,
}));
// 沙箱凭据清空列表（#1013）：notify.env 加全部目标的 env / secretEnv——:539 的阶段允许键、credentialUniverse 的
// exclude、sandboxFor 的容器级 env 置空串都吃这份列表。
// The sandbox credential-clear list (#1013): notify.env plus every target's env / secretEnv — the phase allowed keys at
// :539, credentialUniverse's exclude and sandboxFor's blanked container env all take this list.
const notifyEnvKeyList = notifyEnvKeys(project.notify);
setRedaction(project.redactOutput);
// SANDCASTLE_SCOPE 不登记成敏感值：它是标签名不是凭据，登记了启动日志的范围一行会被打成 `***`（#370、ADR 0014）。
// SANDCASTLE_SCOPE isn't registered as a secret: it's a label name, not a credential, and registering it would turn the startup log's scope line into `***` (#370, ADR 0014).
for (const [envKey, value] of Object.entries(sandcastleEnv())) if (envKey !== "SANDCASTLE_SCOPE") registerSecret(value);
registerSecret(notifyUrl);
for (const { url, secret } of notifyTargets) {
  registerSecret(url);
  registerSecret(secret);
}
// 按轮列议题缓存（#872）：包在 redactingForge 外面，写标签 / 新建议题（addLabel / removeLabel / createIssue）之后失效；
// 另两处失效在每轮调度开头和 prep 会话结束（沙箱里的 agent 用 gh 直接写，不经过这层），见 issue-list-cache.ts。
// The per-pass issue-list cache (#872): wrapped outside redactingForge, invalidated after label / ticket writes
// (addLabel / removeLabel / createIssue); two more invalidations live at the top of every pass and at the end of a prep
// session (the sandbox agent writes with gh directly, bypassing this layer) — see issue-list-cache.ts.
const issueListCache = createIssueListCache();
const forge = invalidatingForge(redactingForge(project.forge, redactKnown), () => issueListCache.clear());
// 跳过原因的去重表（#1393，skip-log.ts）：进程内、不随每轮清空——同一张票同一个原因只打一次（原因换了再打一行），
// 这一轮没出现的票由 pruneSkips 删掉、再出现重新打。只在内存、不落盘（ADR 0009）。
// The skip-reason dedupe table (#1393, skip-log.ts): process-wide, never cleared per pass — one reason prints once
// per ticket (a changed reason prints again), and pruneSkips drops tickets absent this pass so they print again when
// they reappear. Memory-only (ADR 0009).
const skipSeen = new Map<number, Set<string>>();
/** 打一行跳过原因：同一张票同一个原因只打一次（#1393）。 / Prints a skip reason, once per ticket per reason (#1393). */
function skipLog(n: number, line: string): void {
  if (skipOnce(skipSeen, n, line)) console.log(line);
}
/**
 * 主动通知（可选 webhook，notify.ts）：没配 URL 时是空操作；发送失败只警告、不阻塞。URL 是凭据，不进日志；
 * 消息里的 reason 先过脱敏（可能带命令输出）。策略包装器（notify-policy.ts，#1011）在入口再脱敏一次才做分级 /
 * 去重 / 催办判定：分级拦掉信息级（exited 不再推送）、同议题同类事件 1 小时去重、limited 按模型档案去重（清除后
 * 才再推）、stuck / prAwaitingMerge 超时未处理再催；去重状态落在 .sandcastle/logs/notify-state.json，重启不丢，
 * 进状态和进 webhook 的文本都是脱敏后的。多目标（#1013，notify-targets.ts）：notify.targets 的每个目标按各自的
 * format 组装消息体、按各自的 minLevel 过滤（旧配置合成的 generic 目标是 info，行为不变），单个目标发送失败只警告、
 * 不影响其他目标。
 * Proactive notifications (optional webhook, notify.ts): a no-op without a URL; failed sends only warn without blocking. The URL is a credential and never goes to logs; the message's reason passes redaction first (it may carry command output). The policy wrapper (notify-policy.ts, #1011) redacts once more at its entry before the grading / dedup / reminder decisions: grading drops info-level events (exited is no longer pushed), the same event on the same ticket dedupes for an hour, limited dedupes per model profile (pushing again only after a clear), and stuck / prAwaitingMerge remind when overdue and unhandled; the dedup state persists in .sandcastle/logs/notify-state.json and survives restarts, and everything reaching the state or the webhook is redacted. Multi-target (#1013, notify-targets.ts): each notify.targets entry assembles its own message body by format and filters by its own minLevel (the synthesized generic target of an old config is info, so behavior is unchanged), and one target failing only warns without affecting the others.
 */
const notifyInner = createMultiNotifier(notifyTargets, { language: project.language, warn: console.warn });
const notifier = policyNotifier(redactingNotifier(notifyInner, redactKnown), { now: Date.now, root: process.cwd(), cfg: project.notify, redact: redactKnown });
// 范围（#370、ADR 0014）：命令行 --scope（cli 写进进程环境变量）在前、.sandcastle/.env 的 SANDCASTLE_SCOPE 在后。
// required 打开而没设范围时拒绝启动；设了就在启动日志第一行写明这次只处理哪些议题；没设时行为不变。
// Scope (#370, ADR 0014): --scope from the command line (cli writes it into the process env) first, then .sandcastle/.env's
// SANDCASTLE_SCOPE. With required on and nothing set, startup is refused; set, the startup log's first line names which
// tickets this run handles; unset keeps the old behavior.
const SCOPE_RAW = rawScope(process.env.SANDCASTLE_SCOPE, sandcastleEnv().SANDCASTLE_SCOPE);
const scopeRefusal = checkScope(SCOPE_RAW, project.scope.required);
if (scopeRefusal !== undefined) throw new Error(scopeRefusal);
const SCOPE = resolveScope(SCOPE_RAW, () => forge.viewerLogin());
if (SCOPE !== undefined) console.log(scopeLine(SCOPE));

// agent 多久没输出算卡死：库默认 600 秒，太短（门槛失败后的 fix 会话要在后台重跑慢测试，等通知期间没有输出）。
// How long without agent output counts as stuck: the library default of 600 seconds is too short (fix sessions after a failed gate rerun slow tests in the background with no output while waiting).
const AGENT_IDLE_TIMEOUT_S = project.agentIdleTimeoutS;
// 阶段与单个议题时长（S03，#206）：不配时为空对象，guardSandbox / asStage / timeoutScope 什么都不加，只剩空闲超时。
// Stage and ticket time limits (S03, #206): an empty object when unset, so guardSandbox / asStage / timeoutScope add nothing and only the idle timeout remains.
const TIMEOUTS = project.runPolicy.timeouts ?? {};
// git 准备超时统一 30 秒（#863 决定 A）：上游默认 10 秒在 5 并发、机器负载高时偶发超时；五处 createSandbox / prep
// 传同一值，原地重试沿用同一超时（沙箱的超时在创建时定死）。不做 runPolicy 配置项。
// The git-setup timeout is a uniform 30s (#863, decision A): upstream's 10s default trips now and then under load with
// 5 parallel tickets; all five createSandbox / prep sites pass the same value and retries keep it (a sandbox's timeouts
// are fixed at creation). No runPolicy item for it.
const GIT_SETUP_TIMEOUTS = { gitSetupMs: GIT_SETUP_TIMEOUT_MS } as const;
/**
 * 把一次不经 guardSandbox 的会话（prep 的 sandcastle.run）当成一个阶段：signal 在 stageS 秒后以 RunTimeout 中断。
 * Treat one session that doesn't go through guardSandbox (prep's sandcastle.run) as a stage: the signal aborts with a RunTimeout after stageS seconds.
 */
const withStage = <T>(stage: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  const scope = timeoutScope("stage", TIMEOUTS.stageS, stage);
  return fn(scope.signal).finally(scope.dispose);
};
const POLL_INTERVAL_MS = project.pollIntervalMs; // 有空位时隔多久重新调度一次（整理 → prep → plan），看有没有新开得了工的议题 / how often to reschedule when a slot is free (tidy → prep → plan), looking for newly startable tickets
const MAX_ITERATIONS = project.maxIdlePolls; // 连续空转（没有议题在做、也开不出新议题）多少次就结束运行 / how many idle polls in a row (nothing running, nothing startable) end the run
const MAX_PARALLEL = project.maxParallel; // 同时实现的议题数：受测试依赖的服务与机器负载限制；门槛另外排队、同一时间只跑一个（runGate） / tickets implemented at once: limited by test services and machine load; gates queue separately, one at a time (runGate)
const IMPLEMENT_MAX_ITERATIONS = project.implementMaxSessions; // 一个议题最多开几次全新会话；超过说明议题太大，交给人 / maximum fresh sessions per ticket; beyond that the ticket is too big and goes to a human
/**
 * 第一次没做完时脚本留在 issue 上的标记；prep 看到它就按「实现没做完」重新准备，再没做完才打 stuck。
 * Marker the script leaves on the issue when the first attempt didn't finish; prep re-prepares it as "implementation unfinished", and only another failure means stuck.
 */
const REPREP_MARK = "<!-- sandcastle:reprep -->";
/**
 * implementer 的两个完成信号：做完了；遇到必须由人拍板的设计决定（提示词的「设计决定」），议题直接交给人，不再开新会话。
 * The implementer's two completion signals: done; or hit a design decision a human must make (the prompt's "design decisions"), handing the ticket to a human without more sessions.
 */
const COMPLETE = "<promise>COMPLETE</promise>";
const NEEDS_DECISION = "<promise>NEEDS_DECISION</promise>";
/**
 * verify 会话的完成信号（ADR 0019）：浏览器验收做完（❌ / 「未验」照实写进 RESULT.md）就输出，通过与否不在会话里判。
 * The verify session's completion signal (ADR 0019): output it once the browser check is done (❌ / "unverified" items go into RESULT.md as they are); pass or fail isn't judged in the session.
 */
const VERIFIED = "<promise>VERIFIED</promise>";
/**
 * agent 代拍板时 issue 评论的第一行（提示词的「设计决定」）；落地时脚本据此打 sandcastle:decided 并把评论贴到 PR 上。
 * First line of the issue comment when the agent decides on a human's behalf (the prompt's "design decisions"); on landing the script labels sandcastle:decided and copies the comments to the PR.
 */
const DECIDED_MARK = "<!-- sandcastle:decided -->";
/**
 * 控制器恢复被 prep 写坏的正文时评论的第一行（#883）：机器可读标记，让脚本和筛选认得出这条评论，人不解析它。
 * First line of the controller's comment when it restores a body prep broke (#883): a machine-readable marker for
 * scripts and filters to spot the comment; humans never parse it.
 */
const PREP_BODY_RESTORED_MARK = "<!-- sandcastle:prep-body-restored -->";
/**
 * 全部档案撞限额进入等待时议题上评论的标记（#48）；最后一条评论已经是它就不再发（重启后不重复）。
 * Marker on the issue comment posted when every profile hit its limit and the ticket starts waiting (#48); not posted again while it's the last comment (no repeats after a restart).
 */
const LIMITED_MARK = "<!-- sandcastle:limited -->";
/**
 * 父议题被拦下（子议题全关但场景/待办没核对过，#766）时脚本评论的第一行：评论去重靠它、认全部宿主机评论（.some，
 * 不是 .at(-1)）——父议题每轮都重新判定，宿主机在标记之后又发的评论不影响它仍然有效（ADR 0014：多控制进程并发时
 * 可能各评论一次，可接受）。
 * First line of the script's comment when a parent is held (children all closed but the scenario/todos aren't checked
 * yet, #766): dedupe matches this marker over all host comments (.some, not .at(-1)) — the parent is re-judged every
 * pass, and host comments posted after the marker don't invalidate it (ADR 0014: concurrent control processes may each
 * comment once, acceptable).
 */
const PARENT_HELD_MARK = "<!-- sandcastle:parent-held -->";
const REVISE_MAX = project.reviseMax; // reviewer 给 revise 时最多打回几次；之后仍不行就留 PR 给人 / maximum send-backs when the reviewer says revise; after that the PR is left for a human
const VERIFY_MAX = project.verifyMax; // verify 不通过时最多 revise 几轮，与 reviseMax 分开计数；用完仍不通过照常进 review、由 browser-gate 加 verify 的最终结论留给人 / maximum revise rounds when verify fails, counted separately from reviseMax; still failing after that, review proceeds as usual and browser-gate plus verify's final verdict leave it for a human
const CONTEXT_BUDGET = project.contextBudget; // 单个会话的上下文预算 / context budget per session
const REMOTE = project.remote;
const BASE_BRANCH = project.baseBranch;
// 从远端 main 建分支：已合并的代码在远端，不动宿主机本地 main 的工作区。
// Branch from the remote main: merged code is on the remote, and the host's local main worktree isn't touched.
const BASE_REF = `${REMOTE}/${BASE_BRANCH}`;
// 只处理这几个议题（#874）：初始值是环境变量 SANDCASTLE_ONLY（逗号分隔），之后每轮 reloadOnly() 重读配置目录下的
// only.txt——文件存在时整体替换环境变量（不取并集），文件为空（只有注释或空行也算）表示不限范围，改完下一轮
// 生效、不用重启。名字解析不出时上一轮有范围就沿用、上一轮不限范围就暂停领新议题（不放开），都打警告。被选议题 ## Split into 拆出的子议题自动算进范围
//（孙议题递归，refreshOnly 每轮展开），不用手动把子议题加进名单。
// Only these tickets (#874): initially the SANDCASTLE_ONLY environment variable (comma separated), later re-read from
// only.txt in the config directory every pass by reloadOnly() — a present file replaces the variable wholesale (no
// union), an empty file (comments and blank lines included) means no scope limit, and a change applies the next pass
// without a restart. Unparsable names keep a limited previous scope, or pause new pickups after an unlimited one
// (never opening up), with a warning. Children split off via a selected
// ticket's ## Split into count automatically (grandchildren recursively; refreshOnly re-expands every pass), so they
// don't have to be added to the list by hand.
let onlyNames = resolveOnlyRoots(undefined, process.env.SANDCASTLE_ONLY);
// 当前生效的根议题号（onlyNames 解析不出时为 undefined，沿用上一轮的范围）。 / The roots in effect (undefined when onlyNames can't be parsed; the previous scope stays).
let onlyRoots: number[] | undefined = onlyTicketNumbers(onlyNames);
// 是否只做指定议题（#388）：空转退出的判定和文案都随它变，别在多处重复写名单长度；每轮随重读切换（#874）。
// Whether only the named tickets are done (#388): the idle-exit decision and message follow it; don't repeat the list
// length here; it flips with each re-read (#874).
let onlyMode = onlyNames.length > 0;
// 展开后的选中范围（#623）：根议题加上被选议题拆出的全部后代，refreshOnly 每轮更新；allowed 只看它。
// The expanded selection (#623): the roots plus every descendant split off a selected ticket, updated by refreshOnly
// every pass; allowed looks only here.
let onlyScope = new Set<string>(onlyNames);
// 各根议题累计展开出的后代（#874）：根议题还在名单里时重读不清掉，展开失败（forge.issue 出错）时保留上一轮的。
// Descendants accumulated per root (#874): kept across re-reads while the root stays named, and kept from the last
// pass when its expansion fails (a forge.issue error).
let onlyByRoot = new Map<number, Set<number>>();
// 暂停领取（#874）：上一轮不限范围、这轮 only.txt 写了却解析不出（或读不了）时为真——onlyMode 为真、onlyScope
// 为空，allowed 一律 false，在跑的议题照常；空转不计数（等人改好文件，不因空范围结束运行），改好后下一轮恢复。
// Pickup paused (#874): true when the previous pass was unlimited and only.txt is now written but unparsable (or
// unreadable) — onlyMode is true with an empty onlyScope so allowed is always false, running tickets carry on; idle
// passes aren't counted (waiting for the human to fix the file, not ending the run over an empty scope); a fixed
// file resumes the next pass.
let onlyPaused = false;
const allowed = (id: string | number) => !onlyMode || onlyScope.has(String(id).replace(/^#/, ""));

const LABEL = project.labels;
// 提示词：通用模板 + .sandcastle/PROJECT.md 的章节 + 平台命令，启动时渲染一次（改了 PROJECT.md 要重启才生效，主循环每轮检查、变了警告一次，#52）
// Prompts: generic templates + .sandcastle/PROJECT.md sections + forge commands, rendered once at startup (restart after changing PROJECT.md; the main loop checks every pass and warns once per change, #52)
const DOC = loadProjectDoc();
const projectDocChanged = projectDocWatcher(() => readFileSync(projectDocPath(), "utf8"));
const PROMPTS = renderPrompts({ doc: DOC, forgeGuide: forge.agentGuide(), labels: LABEL, language: project.language });
const APPEND_ONLY: ReadonlySet<string> = new Set(project.appendOnlyFiles);

/**
 * 调度顺序：main 坏了的修复议题排最前，其余按编号从小到大（早建的议题通常是后面议题的 blocker）。
 * Scheduling order: main-broken fix tickets first, the rest by ascending number (older tickets usually block later ones).
 */
// 泛型参数（#912）：judgeQueue 的 sort 回调按参数反推 T，写成具体类型会把候选收窄成 { number, labels }。
// Generic parameter (#912): judgeQueue's sort callback infers T contravariantly from it — a concrete parameter type
// would narrow the candidates down to { number, labels }.
const byUrgency = <T extends { number: number; labels: string[] }>(a: T, b: T) => {
  const urgent = (i: T) => (i.labels.includes(LABEL.mainBroken) ? 0 : 1);
  return urgent(a) - urgent(b) || a.number - b.number;
};

// 同一会话超过预算前自动压缩；预算本身靠 prep 把议题切小来保证。
// A session compacts automatically before exceeding the budget; the budget itself is upheld by prep cutting tickets small.
const claudeEnv = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(CONTEXT_BUDGET) };

/**
 * 解析 `gh repo view --json nameWithOwner,url` 的输出（#573）成 ghRepoEnv 的入参：nameWithOwner 不是非空串、或 url
 * 不是字符串时抛错（gh 输出异常，启动即失败，同 sh 失败）；url 的主机是 github.com 时不带 host（gh 的默认主机）。
 * Parses `gh repo view --json nameWithOwner,url` output (#573) into ghRepoEnv's input: a nameWithOwner that isn't a
 * non-empty string, or a url that isn't a string, throws (gh output gone wrong; a startup failure, same as an sh
 * failure); a github.com url host carries no host (gh's default host).
 */
function ghRepoOf(out: string): { nameWithOwner: string; host?: string } {
  const parsed = JSON.parse(out) as { nameWithOwner?: unknown; url?: unknown };
  if (typeof parsed.nameWithOwner !== "string" || parsed.nameWithOwner === "" || typeof parsed.url !== "string") {
    throw new Error(t(`gh repo view 的输出不是预期的形状：`, `gh repo view output isn't in the expected shape: `) + out.slice(0, 200));
  }
  const host = new URL(parsed.url).host;
  return host === "github.com" ? { nameWithOwner: parsed.nameWithOwner } : { nameWithOwner: parsed.nameWithOwner, host };
}

// 宿主机 gh 解析一次本仓库（#573）：ECS 沙箱里 origin 是 syncIn 的 bundle、gh 定位不到仓库，会话 env 要注入 GH_REPO
// （url 的主机不是 github.com 时再加 GH_HOST，见 ghRepoEnv）；agentApp 签安装 token 也要仓库名。两个需求都没有时
// （本地 Podman、未配 agentApp）不调 gh，启动不多一次调用；必须在宿主机仓库里取（沙箱里的 origin 是 bundle）。
// sh 失败直接抛错退出，同原 agentApp 路径。
// The host's gh resolves this repository once (#573): inside the ECS sandbox origin is the syncIn bundle and gh can't
// locate the repository, so the session env needs GH_REPO injected (plus GH_HOST when the url's host isn't github.com,
// see ghRepoEnv); minting agentApp's installation token needs the repository name too. With neither need (local Podman,
// no agentApp) gh is not called and startup gains no extra call; it must be resolved in the host repository (the
// sandbox's origin is the bundle). An sh failure throws and exits, same as the former agentApp path.
const ghRepo = project.agentApp !== undefined || (ecsInfoOf(project.sandbox) !== undefined && project.forge.name === "github")
  ? ghRepoOf(sh("gh", ["repo", "view", "--json", "nameWithOwner,url"]))
  : undefined;

/**
 * agent 的 GitHub 凭据（#188）：配了 agentApp 时宿主机用 App 私钥签只限本仓库的安装 token，runAgent 每个会话开始前
 * 取一次、由 agentFor 从 stdin 交给 agent（Claude 和别家档案都算）。私钥只在宿主机内存里（私钥文件不进沙箱，ADR 0004）；
 * 签出的 token 不进容器 env（见 containerCredentialsCleared）、不进任何命令行。仓库名取自上面的 ghRepo（宿主机只解析
 * 一次，ECS 的 GH_REPO 注入也用它）：App 装在账号下的所有仓库，签 token 必须用 repositories 限定到当前仓库（agent-token.ts）。
 * env 注入先留在 main.ts，挪进 src/sandbox/ 是以后的事（ADR 0008）。
 * The agent's GitHub credential (#188): with agentApp configured, the host signs an installation token scoped to this
 * repository with the App's private key; runAgent fetches it before each session and agentFor hands it to the agent over
 * stdin (Claude and third-party profiles alike). The key lives only in host memory (the key file never enters the sandbox, ADR 0004);
 * the minted token reaches neither the container env (see containerCredentialsCleared) nor any command line. The repository
 * name comes from ghRepo above (resolved on the host exactly once; the ECS GH_REPO injection uses it too): the App is
 * installed on every repository of the account, so minting must scope repositories to this one (agent-token.ts).
 * Env injection stays in main.ts for now; moving it into src/sandbox/ is future work (ADR 0008).
 */
const agentTokens = project.agentApp && ghRepo
  ? createAgentTokenSource({
    appId: project.agentApp.appId,
    installationId: project.agentApp.installationId,
    privateKey: readFileSync(project.agentApp.privateKeyPath, "utf8"),
    repo: ghRepo.nameWithOwner,
  })
  : undefined;

/**
 * 当天 token 合计是否已到上限（spendLimit.dayTokens，#152）：未配或没到返回 undefined，已到返回已用和上限。
 * 每次现算（usage.jsonl 全量读回再筛本地日期），不缓存——别的并行议题随时在追加记录。
 * Whether today's token total is over the day cap (spendLimit.dayTokens, #152): undefined when unconfigured or under it, the spend and the cap once reached.
 * Always computed fresh (usage.jsonl read back in full, then filtered to the local date), never cached — parallel tickets append records at any time.
 */
function dayCapHit(): { used: number; limit: number } | undefined {
  const limit = project.spendLimit.dayTokens;
  if (limit === undefined) return undefined;
  const used = daySpend(readAllUsage(), new Date());
  return used >= limit ? { used, limit } : undefined;
}

/**
 * 跑一次 agent 会话：阶段用哪个档案（模型、厂商）由 .sandcastle/models.json 决定，撞限额换下一个（models.ts）。
 * 用量追加到 .sandcastle/logs/usage.jsonl，也放进 usage（撞限额换档案的那次也记一条 limited）；build 收集的会进 PR 的用量表，prep 的落地时从 usage.jsonl 读回，rebase 的不进表（rebase 之后的复审没通过时，它的用量表附在留 PR 的评论里，#71）。
 * 各模型的用量（含子代理，如第三方档案下看截图的小模型）从 stream-json 的 result 行收进记录的 models 字段（#53）。
 * Run one agent session: which profile (model, vendor) a phase uses comes from .sandcastle/models.json, switching to the next on limits (models.ts).
 * Usage is appended to .sandcastle/logs/usage.jsonl and also pushed onto usage (a session that hit a limit and switched profiles gets a limited record too); build's collected records go into the PR's usage table, prep's are read back from usage.jsonl on landing, rebase's stay out of the table (when the re-review after a rebase fails, its usage table is attached to the comment leaving the PR, #71).
 * Per-model usage (subagents included, e.g. the small model reading screenshots under a third-party profile) is collected from stream-json result lines into the record's models field (#53).
 * estimate（#782 拆议题校准）和 handoff（#778 交接）并成一个 meta 透传给 recordUsage：estimate 只有 implement 阶段的记录会带上它和 budgetWrap / soft（那边按阶段过滤，其他阶段传了也不写），handoff 是本次会话的属性、原样写入（由 implementAndReview 每次会话前的 writeHandoff 填，#807）。
 * estimate (#782 split calibration) and handoff (#778 handoff) fold into one meta passed through to recordUsage: estimate reaches only implement-phase records with budgetWrap / soft (filtered by phase there, other phases drop it even when passed), while handoff is a property of this session, written as is (filled by writeHandoff before each of implementAndReview's sessions, #807).
 */
async function runAgent<T extends AgentRun>(
  phase: Phase,
  issue: string,
  name: string,
  usage: UsageRecord[],
  fn: (agent: sandcastle.AgentProvider, profile: Profile) => Promise<T>,
  meta?: { estimate?: TicketEstimate; handoff?: boolean },
  // noForgeToken（#746，验收冲突补救的会话用）：不签 ghToken、凭据清单按 accept 的口径去掉平台 token 键——
  // 补救会话在外部 PR 分支上解冲突，宿主机随后用自己的 git 凭据 push，会话不需要也拿不到任何平台 token。
  // noForgeToken (#746, used by the acceptance conflict remedy's sessions): no ghToken is minted and the credential
  // list drops the platform token keys accept-style — the remedy sessions resolve conflicts on the external PR
  // branch while the host pushes with its own git credentials afterwards, so the sessions need no platform token
  // and must not hold one.
  opts?: { noForgeToken?: boolean },
): Promise<T> {
  // 这次尝试收到的各会话 result 行 modelUsage（agentFor 的 onModelUsage 回调收集，含子代理的模型）；
  // 每次 (p) => 调用开头重置：撞限额换档案后，撞的那次只带它自己的，正常那次不带前面失败尝试的。
  // The modelUsage of this attempt's session result lines (collected by agentFor's onModelUsage callback, subagent models included);
  // reset at the start of every (p) => call: after a limit switches profiles, the limited record carries only its own, the final one none of the failed attempts'.
  let modelUsage: Record<string, ModelUsageEntry>[] = [];
  // 花费上限（#151 单个议题 / #152 每天）：开每个会话之前先过 spendGate（从 runAgent 抽出的可注入检查，budget.ts；行为不变——
  // 每天超限睡到本地 0 点后恢复，单个议题超限抛 BudgetExceeded 给调用方，implement / review 等走落地的失败分支、prep 走自己的 catch，都打 stuck）。
  // Spend caps (#151 per ticket, #152 per day): every session passes spendGate first (the injectable check extracted from runAgent, budget.ts; behavior unchanged —
  // over the day cap it sleeps to local midnight and resumes; over the ticket cap BudgetExceeded goes to the caller, implement / review etc. taking the landing's failure branch and prep its own catch, both marking stuck).
  await spendGate(issue, {
    records: readAllUsage,
    caps: project.spendLimit,
    now: () => new Date(),
    sleepUntil,
    log: console.log,
  });
  // 每个会话开始前取一次 agent 的 GitHub App 安装 token（#188）：没配 agentApp 时是 undefined，行为不变。
  // 有缓存就用缓存（agent-token.ts 按过期时间续签），所以这里通常没有网络请求。签不签的判定在 accept-remedy
  // 的纯函数 sessionMintsToken（#746 评审抽出，测试锁住）：accept（#706、ADR 0017）和验收冲突补救的会话
  // （opts.noForgeToken）连签都不签——验收会话不拿任何平台 token，allowedCredentials 也把 forge 的 token 键
  // 从清单里去掉；main.ts 只调用判定，不在这里重写条件。
  // Fetch the agent's GitHub App installation token before each session (#188): undefined without agentApp, so behavior is unchanged.
  // A cached token is reused (agent-token.ts renews by expiry), so this usually makes no network request. Whether to mint
  // lives in accept-remedy's pure sessionMintsToken (extracted in the #746 review, test-locked): accept (#706, ADR 0017)
  // and the acceptance conflict remedy's sessions (opts.noForgeToken) don't even mint — an acceptance session gets no
  // platform token at all and allowedCredentials also drops the forge's token key from the list; main.ts only calls the
  // decision, never re-derives the condition here.
  const ghToken = sessionMintsToken(phase, opts?.noForgeToken) && agentTokens !== undefined ? await agentTokens.get() : undefined;
  // 现签的 agent token 也登记成敏感值（#236）：剩余不到 10 分钟时会重签，所以每个会话都登记一次；旧值保留。
  // The freshly minted agent token registers as a secret too (#236): it's re-minted with under 10 minutes left, so every session registers once; old values stay.
  registerSecret(ghToken);
  const { run, profile } = await runWithProfile(
    phase,
    name,
    (p) => {
      modelUsage = [];
      // allowedCredentials（S05d2，#254）：配了清单时传本阶段允许的凭据，agentFor 从 stdin 注入、env -u 其余；
      // 不配时 undefined，agentFor 的命令行和 stdin 与原来逐字相同。
      // allowedCredentials (S05d2, #254): with the list configured, passes this phase's allowed credentials — agentFor
      // injects them over stdin and env -u's the rest; undefined without it, leaving agentFor's command line and stdin byte-for-byte as before.
      // claudeEnv 和项目 env 只由 sandboxFor 放进容器级 env，这里不再重复传：@ai-hero/sandcastle 0.14 起两边有同名键就直接报错。
      // claudeEnv and the project env reach the container-level env through sandboxFor only; passing them here too makes @ai-hero/sandcastle 0.14+ throw on the overlapping keys.
      return fn(agentFor(p, {}, phase, (mu) => modelUsage.push(mu), ghToken, allowedCredentials(phase, opts?.noForgeToken), notifyEnvKeyList), p);
    },
    (p, r, hit) => {
      usage.push(recordUsage(issue, phase, r, name, p, true, modelUsage, meta));
      // 真撞限额记一条 resource / usage limit 事件（#636，#274 定的「撞限额记一条」挪到这里）：所有阶段都在这按档案记；
      // 按 limits.json 记录跳过走不到 onLimited、不记。常规限额通知仍由原处发（limitedComment / prep 分支的 notifier），
      // 这里只在 hit.checkConfig（#756，同一档案连续 3 次可疑限额）时补一条 limited 通知，请人检查档案配置。
      // A fresh limit hit records one resource / usage-limit event (#636 — #274's "one event per limit hit" moved here):
      // every phase records per profile at this spot; a skip by limits.json records never reaches onLimited and records
      // nothing. Ordinary limit notifications still go out from their original spots (limitedComment / the prep branch's
      // notifier); here a limited notification goes out only on hit.checkConfig (#756, the same profile suspected 3 times
      // in a row), asking a human to check the profile's config.
      if (hit?.checkConfig) {
        void notifier({ event: "limited", issue, url: forge.issueUrl?.(issue), reason: M.notifySuspectedLimit(p.name), profiles: [p.name] });
      }
      if (hit !== undefined) {
        recordIssueFailure(new Error(hit.message), {
          issue,
          phase,
          class: "resource",
          reason: REASON.usageLimit,
          profile: p.name,
          // 认不出重置时间（resetAt 为 null）时 until 是估算的 now+1h、不是解析出来的：不写，inspect 显示「恢复时间未知」。
          // With an unreadable reset time (resetAt null), until is an estimate (now+1h), not a parsed value: leave it out; inspect shows an unknown recovery time.
          until: hit.resetAt === null ? undefined : new Date(hit.until).toISOString(),
          evidence: hit.message,
        });
      }
    },
  );
  usage.push(recordUsage(issue, phase, run, name, profile, false, modelUsage, meta));
  return run;
}

// ---------------------------------------------------------------------------
// 每个议题的测试环境：项目配置的 isolation（独立的测试库、前缀……），关沙箱后回收。
// Each ticket's test environment: the project's isolation (separate test databases, prefixes…), reclaimed after the sandbox closes.
// ---------------------------------------------------------------------------

/**
 * 这个议题进沙箱的测试环境（S07c、ADR 0011）：声明了服务时先建每个议题租户（名字以 runId 作议题号），连接串并进 env；项目
 * isolation.env 写的值后并进去、优先——项目可以覆盖连接串。没声明服务时 env 和租户都和以前完全一样。
 * 租户名由调用方写进交付状态（build 写；main 兜底检查不写），密码已在 createTenants 里登记脱敏。
 * ECS 沙箱例外（#543，ADR 0011 的 ECS 例外）：不起宿主机容器、不建租户，连接串来自 ecsServiceEnv（同任务辅助容器的
 * localhost；postgres trust 认证无密码），项目 isolation.env 同样最后合并、能覆盖。
 * This ticket's test env for the sandbox (S07c, ADR 0011): with services declared, the per-ticket tenants are created first (runId
 * doubling as the issue in the tenant name) and their connection strings merge into env; the project's isolation.env values merge last
 * and win, so a project can override. Without services, both env and tenants are exactly as before. The caller records tenant names
 * in the delivery state (build does; the main fallback check doesn't), and the passwords are already registered for redaction.
 * The ECS sandbox is the exception (#543, ADR 0011's ECS exception): no host containers, no tenants — the connection strings come
 * from ecsServiceEnv (same-task sidecars over localhost; postgres on trust auth with no password), with the project's
 * isolation.env still merging last and winning.
 */
async function testEnv(runId: string): Promise<{ env: Record<string, string>; tenants: Tenant[] }> {
  const projectEnv = project.isolation.env(runId);
  const services = project.isolation.services;
  // ECS 分支在早退之前：宿主机一套（runningServices）在 ECS 下不存在，但连接串要照给。辅助容器自 #544 起就在任务定义里
  //（健康检查、主容器 dependsOn HEALTHY），这里的 localhost 端口有同任务的辅助容器在听。
  // The ECS branch sits before the early return: the host-side set (runningServices) never exists under ECS, yet the
  // connection strings must still be handed out. The sidecars have been in the task definition since #544 (health
  // checks, the main container's dependsOn HEALTHY), so same-task sidecars listen on these localhost ports.
  if (ecsInfoOf(project.sandbox) && hasDeclaredServices(services)) {
    return { env: { ...ecsServiceEnv(services), ...projectEnv }, tenants: [] };
  }
  if (!runningServices || !hasDeclaredServices(services)) return { env: projectEnv, tenants: [] };
  const tenants = await createTenants(execStdin, runningServices, services, {
    repo: process.cwd(), issue: runId, now: new Date(),
    // perTicket 实例（S07e）由 podmanRun 按议题起，起好就 trackContainer 登记（退出时统一删，没就绪也清）；expires 按单个议题时长算。
    // A perTicket instance (S07e) is started per ticket by podmanRun and tracked with trackContainer right away (removed on exit
    // even when it never became ready); expires follows the per-ticket duration.
    podman: podmanRun, onCreated: trackContainer, ticketS: TIMEOUTS.ticketS,
  });
  return { env: { ...Object.assign({}, ...tenants.map((tn) => tn.env)), ...projectEnv }, tenants };
}
async function dropTenantsQuietly(runId: string, tenants: readonly Tenant[]) {
  // 删租户的报错不外抛（dropTenants 自己也只警告）：清理要走到底，残留的租户随共享容器在进程退出时一起消失（ADR 0011）。
  // 没租户（没声明服务）时什么都不做。
  // Tenant-drop errors don't escape (dropTenants only warns on its own): cleanup runs to the end, and leftover tenants die with the shared containers at process exit (ADR 0011).
  // With no tenants (no services declared) this does nothing.
  if (!runningServices || tenants.length === 0) return;
  try {
    await dropTenants(podmanRun, execStdin, runningServices, tenants);
  } catch (e) {
    console.warn(t(`  ⚠ #${runId} 删租户出错：`, `  ⚠ #${runId} dropping tenants failed: `) + String(e).slice(0, 500));
  }
}
/**
 * 建沙箱失败或超时（还没进带 finally 的 try）时只删本次的租户再抛原错：isolation.cleanup 照旧不调，没声明服务时行为不变。
 * When creating the sandbox fails or times out (before the try with the finally), drop only this run's tenants and rethrow:
 * isolation.cleanup is still not called, so without services nothing changes.
 */
async function createdOrDropTenants<T>(runId: string, tenants: readonly Tenant[], create: () => Promise<T>): Promise<T> {
  try {
    return await create();
  } catch (e) {
    await dropTenantsQuietly(runId, tenants);
    throw e;
  }
}
async function dropTestResources(runId: string, tenants: readonly Tenant[]) {
  await dropTenantsQuietly(runId, tenants);
  try {
    await project.isolation.cleanup?.(runId);
  } catch (e) {
    console.warn(t(`  ⚠ #${runId} 测试资源回收出错：`, `  ⚠ #${runId} test resource cleanup failed: `) + String(e).slice(0, 500));
  }
}

// 浏览器验收的产物：implementer 写在 worktree 的 .browser-check/（.gitignore 忽略），关沙箱前拷到项目里的
// `.sandcastle/artifacts/<议题>/<交付>/<尝试>/`（S08c，#260，之前是系统临时目录），带 manifest.json 绑定这次交付的
// SHA 证据（headSha / reviewedSha / browserAt，见 artifacts.ts）；开 PR 时把截图用 `gh --attach` 上传（正文
// Browser check 一节里引用了路径，gh 改写成上传地址、显示在那里）、RESULT.md 写进正文。清单只是证据，不参与
// 任何门槛判定（ADR 0005 的过期判定不动），按日志规则（14 天）由 pruneLogDir 清理。
// Browser check output: the implementer writes it to .browser-check/ in the worktree (ignored by .gitignore); before
// the sandbox closes it's copied into the project's `.sandcastle/artifacts/<issue>/<delivery>/<attempt>/` (S08c, #260;
// previously the system temp directory), with a manifest.json binding this delivery's SHA evidence (headSha /
// reviewedSha / browserAt, see artifacts.ts); when opening the PR screenshots are uploaded with `gh --attach` (the
// Browser check section of the body references their paths, which gh rewrites to the uploaded addresses so they show
// there) and RESULT.md goes into the body. The manifest is evidence only and feeds no gate decision (ADR 0005's
// staleness rules stay put); pruneLogDir prunes it by the log rules (14 days).
const BROWSER_DIR = ".browser-check";

/** collectBrowserCheck 的产物绑定（S08c）：交付 ID / 尝试号取不到时由它兜底成 unknown / 1。 / The delivery binding for collectBrowserCheck (S08c): it falls back to unknown / 1 when the id or attempt is unavailable. */
type CheckBinding = { delivery?: string; attempt?: number; headSha?: string; browserAt?: string; reviewedSha?: string };
/** 收集结果：BrowserCheck 之外多带清单的路径、校验值和签名（没写成就不带；sig / publicKey 签不上时不带，#410）。 / The collected result: BrowserCheck plus the manifest's path, checksum and signature (absent when it couldn't be written; sig / publicKey drop out when signing fails, #410). */
type CollectedCheck = BrowserCheck & { manifest?: { manifestPath: string; sha: string; sig?: string; publicKey?: string } };

function collectBrowserCheck(worktreePath: string, issueId: string, binding: CheckBinding = {}): CollectedCheck | undefined {
  const from = join(worktreePath, BROWSER_DIR);
  // 不跟随符号链接（#753）：PR 验收时 .browser-check/ 由 PR 的代码写，链接可能指向宿主机文件；不是真目录就当没交产物。
  // Never follow symlinks (#753): during PR acceptance the PR's code writes .browser-check/ and a link may point at host files; anything but a real directory counts as no artifacts.
  if (!lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  // 交付 ID / 尝试号取不到（调用方没接交付状态）时落在 unknown / 1，产物照存：目录按交付分层只是归档，不参与判定。
  // An unavailable id / attempt (the caller didn't wire the delivery state) lands under unknown / 1; the output is still stored — the per-delivery layout is an archive only and feeds no decision.
  const delivery = binding.delivery ?? "unknown";
  const attempt = binding.attempt ?? 1;
  const store = localArtifactStore(process.cwd());
  const to = store.dir(issueId, delivery, attempt);
  if (!copyBrowserDir(from, to)) return undefined;
  const resultFile = join(to, "RESULT.md");
  // 清单失败只警告、不能让验收失败：清单是证据（ADR 0009），丢了不改变任何结论。
  // A manifest failure only warns and never fails the check: it's evidence (ADR 0009), and losing it changes no conclusion.
  let manifest: CollectedCheck["manifest"];
  try {
    const manifestPath = store.writeManifest(
      to,
      buildManifest(to, {
        issue: issueId,
        delivery,
        attempt,
        headSha: binding.headSha,
        reviewedSha: binding.reviewedSha,
        browserAt: binding.browserAt,
        createdAt: new Date().toISOString(),
      }),
    );
    // 配了 S3 镜像（S12a，#326）就写完清单立刻上传该目录；upload 失败只告警不抛，不影响这里的返回值。
    // With the S3 mirror configured (S12a, #326), the directory goes up right after the manifest is written; an upload
    // failure only warns and never changes this return value.
    artifactMirror?.upload(to);
    // 写完立刻校验一次（S09b，#274）：清单或产物坏了记一条 incomplete 事件，不挡验收——清单是证据（ADR 0009），
    // 验收结论不受它影响，返回值不变。交付 / 尝试有真实值才带上（unknown / 1 只是归档占位）。
    // Verify once right after writing (S09b, #274): a broken manifest or artifact records one incomplete event without
    // failing the check — the manifest is evidence (ADR 0009), the verdict doesn't depend on it, and the return value is unchanged.
    // The delivery / attempt go in only when real (unknown / 1 are archive placeholders).
    const check = verifyManifest(to, store.readManifest(to));
    if (!check.ok) {
      appendEvent(failureEventFor(undefined, {
        issue: issueId,
        delivery: binding.delivery,
        attempt: binding.attempt,
        phase: "browser",
        class: "incomplete",
        reason: check.reason,
      }));
    }
    manifest = { manifestPath, sha: sha256File(manifestPath) };
    // 清单签名（#410，#375 决定 1A）：签落盘后 manifest.json 的原始字节，sig / publicKey 随交付记录保存，私钥
    // 只在本机（~/.config/sandpipe/signing/ed25519.key，见 src/signing.ts），不进记录、日志或沙箱。签名放在
    // 单独的 try 里：读不到 home、写不了密钥目录时只警告、不带 sig / publicKey，manifest 照样返回，验收结论
    // 不变（照上面「清单失败只警告」的原则——清单是证据，ADR 0009）。
    // Manifest signing (#410, #375's decision 1A): sign the raw bytes of the manifest.json just written; sig /
    // publicKey travel with the delivery record while the private key stays on this machine
    // (~/.config/sandpipe/signing/ed25519.key, see src/signing.ts) and never enters a record, log or sandbox. Signing
    // sits in its own try: an unreadable home or an unwritable key directory only warns and leaves sig / publicKey
    // out — the manifest still returns and the verdict is unchanged (the "manifest failures only warn" principle
    // above; a manifest is evidence, ADR 0009).
    try {
      const { privateKey, publicKeyPem } = loadOrCreateKey(signingKeyDir());
      manifest = { ...manifest, sig: signBytes(readFileSync(manifestPath), privateKey), publicKey: publicKeyPem };
    } catch (e) {
      console.warn(t(`  ⠂ #${issueId} 清单没签上（不影响验收与合并）：`, `  ⠂ #${issueId} couldn't sign the artifact manifest (the check and merge are unaffected): `) + errorLine(e));
    }
  } catch (e) {
    console.warn(t(`  ⠂ #${issueId} 验收产物清单没写上（不影响验收与合并）：`, `  ⠂ #${issueId} couldn't write the browser-check artifact manifest (the check and merge are unaffected): `) + errorLine(e));
  }
  return {
    result: readRegularFile(resultFile)?.trim(),
    shots: readdirSync(to).filter((f) => SHOT_NAME.test(f) && lstatSync(join(to, f)).isFile()).sort().map((f) => join(to, f)),
    manifest,
  };
}

/** 验收说明（implementer 写在 worktree 的 `.pr-notes/验收说明.md`，不提交）：必须在关沙箱前读——
 *  close 在 worktree 没有未提交改动时会删掉 worktree，被 gitignore 的文件不算改动。 */
function readAcceptanceNotes(worktreePath: string): string | undefined {
  const file = join(worktreePath, ".pr-notes", "验收说明.md");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
}

// 合并门槛：脚本自己跑，不信 agent 的口头结论。脚本内容与输出约定见项目配置的 gate（profile.ts 的 GateConfig）。
// 输出里有一行 GATE_TIER: full|selected，脚本据此计数、写进 PR；重跑才通过时有 GATE_FLAKY。
// Merge gate: the script runs it itself rather than trusting the agent's word. Script and output conventions: the project's gate (GateConfig in profile.ts).
// The output has a line GATE_TIER: full|selected, which the script counts and writes into the PR; GATE_FLAKY appears when a rerun was needed to pass.
/**
 * 沙箱 provider 是不是 isolated（Daytona 等远程沙箱，S13，#216）：是的话 worktree 在远端，宿主机读不到没提交的产出。只算一次。
 * Whether the sandbox provider is isolated (Daytona and other remote sandboxes, S13, #216): if so the worktree is remote
 * and the host can't read uncommitted outputs. Computed once.
 */
let isolatedProvider: boolean | undefined;
const isIsolated = (): boolean => (isolatedProvider ??= (() => {
  try {
    return (project.sandbox({}) as { tag?: string }).tag === "isolated";
  } catch {
    return false;
  }
})());

/**
 * 读没提交的产出（`.pr-notes/`、`.browser-check/`）用的宿主机目录：bind-mount 下就是 worktree，isolated 下先从沙箱取回到临时目录。
 * The host directory to read uncommitted outputs (`.pr-notes/`, `.browser-check/`) from: the worktree under bind-mount,
 * a temp dir fetched from the sandbox under isolated.
 */
const outputsDir = (sandbox: Sandbox): Promise<string> =>
  isIsolated() ? pullOutputs((c) => sandbox.exec(c)) : Promise.resolve(sandbox.worktreePath);

const GATE_RERUN_MAX = project.gate.rerunMax;
type GateTier = "selected" | "full";
const gateTier = (stdout: string): GateTier => (stdout.includes("GATE_TIER: selected") ? "selected" : "full");
const gateTierName = (tier: GateTier) => (tier === "selected" ? t("按依赖选", "dependency-selected") : t("完整", "full"));
const GATE_SCRIPT = project.gate.script({ baseRef: BASE_REF });

// 门槛同一时间只跑一个（不分档位）：并行跑时 CPU 与测试依赖的服务都被挤满，反而比先后跑更慢、更容易超时。
// 门槛独占时可以给更多资源（项目配置 gate.env，比如更多 worker）。
// Only one gate runs at a time (regardless of tier): in parallel, CPU and the test services saturate, making them slower and more timeout-prone than running in sequence.
// With the gate to itself it can be given more resources (project config gate.env, e.g. more workers).
// PR 验收 > 议题 > 兜底让位：有 PR 验收或议题在等门槛时 main 兜底完整测试不开跑（已开跑的不中断），同档内先来先得（src/gate-queue.ts）。
// PR acceptance, then tickets, then the yielding fallback: the main fallback full run doesn't start while a PR acceptance or a ticket waits for the gate (one already running is not interrupted); first come first served within a tier (src/gate-queue.ts).
const gateQueue = createGateQueue({
  onYield: (n) =>
    console.log(
      t(`  ⏳ main 兜底完整测试让位：${n} 个议题 / PR 验收在等门槛，先跑它们的`, `  ⏳ The fallback full run on main yields: ${n} ticket(s) / PR acceptance(s) waiting for the gate go first`),
    ),
});
type ExecResult = { stdout: string; stderr?: string; exitCode: number };

const GATE_LOG_DIR = ".sandcastle/logs";
/** 报错的完整内容（含堆栈）：终端和 issue 评论只写一行，全文追加到这里。 / Full errors (with stacks): the terminal and issue comments get one line, the full text is appended here. */
const ERROR_LOG = ".sandcastle/logs/errors.log";

/**
 * 跑一次门槛：所有门槛排同一个队，PR 验收（prio "accept"）优先于议题（"ticket"），两者都优先于 main 兜底（"fallback"）；用时（和排队时间）打进日志，并追加在输出末尾一行 GATE_TIME（进 PR 的 Gate 一节）。
 * 运行中输出实时写进 .sandcastle/logs/gate-*.log，定时打印心跳（gate-progress.ts 的 HEARTBEAT_MS）。
 * Run the gate once: all gates share one queue, PR acceptance (prio "accept") ahead of tickets ("ticket"), both ahead of the main fallback ("fallback"); the time taken (and time queued) is logged and appended as a GATE_TIME line at the end of the output (goes into the PR's Gate section).
 * While running, output is written live to .sandcastle/logs/gate-*.log and a heartbeat is printed periodically (HEARTBEAT_MS in gate-progress.ts).
 * opts.hostDir 是 worktree 的宿主机路径：门槛命令被包进单条 sh，跑完把真实退出码写进 worktree 下的结果文件（#922 之一，src/gate-result.ts）；exec 返回 125 / 255 时先读它，按真实退出码判通过 / 失败，不再当基础设施故障整段重跑（读不到仍按基础设施故障）。不传时命令仍被包（无害），但不读文件。
 * opts.onSlot 是槽位状态回调（#1155 评审决定）：入队前标 gate-queued、真开跑标 working，调用方拿它写交付状态快照（gateAndCollect 传 delivery.bump）。不传不打扰。
 * opts.onSlot is the slot-state callback (#1155 review decision): gate-queued on enqueue, working once the gate actually starts; callers use it to write the delivery-state snapshot (gateAndCollect passes delivery.bump). Absent = untouched.
 * opts.hostDir is the worktree's host path: the gate command is wrapped in a single sh that writes the real exit code into a result file under the worktree (part of #922, src/gate-result.ts); when exec returns 125 / 255 the file is read first and the verdict follows the real exit code instead of an infrastructure-failure rerun of the whole step (unreadable still means infrastructure failure). Without it the command is still wrapped (harmless) but the file is never read.
 */
async function runGate<R extends ExecResult>(
  exec: (command: string, opts?: SandboxExecOptions) => Promise<R>,
  issueId: string,
  env: Record<string, string>,
  prio: GatePriority = "ticket",
  label?: string,
  opts: { blankToken?: boolean; hostDir?: string; onSlot?: (slotState: SlotState) => void } = {},
): Promise<R & { unverifiedPass?: GateUnverifiedPass }> {
  const queued = Date.now();
  // 排队就算占着槽位（#1155 评审决定）：gate-queued / working 两笔槽位状态由 queueWithSlot 在入队和队列放行时标
  // （src/slot-state.ts，#1170 抽出），onSlot 照旧经调用方 delivery.bump 写盘。
  // Queueing still occupies the slot (#1155 review decision): queueWithSlot marks the two slot states (src/slot-state.ts,
  // extracted in #1170), gate-queued on enqueue and working on release; onSlot still hits disk through the caller's
  // delivery.bump.
  const go = async () => {
    const waited = Date.now() - queued;
    if (waited > 5_000) console.log(t(`  ⏳ #${issueId} 排队 ${duration(waited)}后开始跑门槛`, `  ⏳ #${issueId} starting the gate after queueing ${duration(waited)}`));
    const started = Date.now();
    // stderr 并进 stdout：命令找不到、typecheck 报错这类原因多半写在 stderr，不并进来 baseline 和 PR 里只看到「失败」。
    // Merge stderr into stdout: causes like a missing command or typecheck errors usually go to stderr; without this, baseline and the PR only show "failed".
    const progress = startGateProgress({ issueId, logDir: GATE_LOG_DIR });
    // nonce 和结果文件路径提到 try 外：exec 返回 125 / 255 时在 try 外读宿主机上的结果文件（#922 之一）。
    // The nonce and the result-file path live outside the try: on exec returning 125 / 255 the result file is read on the host outside it (part of #922).
    const nonce = randomBytes(8).toString("hex");
    const rel = gateResultRel(issueId, nonce);
    let r: R;
    try {
      // 一次门槛算一个阶段（S03，#206），排队的时间不算：超过 stageS 以 RunTimeout 拒绝，调用方关沙箱时容器一起停掉。
      // One gate run is one stage (S03, #206), queueing excluded: past stageS it rejects with a RunTimeout and the container stops when the caller closes the sandbox.
      // 配了清单时（S05d2，#254）门槛只拿 gate 阶段允许的凭据、经 exec 的 stdin 注入（gateCredentialHead），
      // 命令行里不出现凭据值；不配时命令与现在逐字相同、不给 exec 传 stdin（验收标准 3）。blankToken
      // （#658 PR 验收的门槛）把全部已知平台 token 键从注入清单里也去掉（#726），并把 gate.env / isolation.env
      // 里显式写的这些键从 plain env 里删掉（#741，acceptGateEnv）：只清容器级挡不住 stdin 注入和 envPrefix
      // 这两路（#720 验收意见 1）。过滤在 gateCredentialHead 之前：配了清单时不在全集里的平台键（如 GitHub
      // 项目在 gate.env 写了 GITLAB_TOKEN）会被当非受管键保留，只在没配清单时过滤会漏掉。
      // With the list configured (S05d2, #254) the gate gets only the gate phase's allowed credentials, injected over
      // exec's stdin (gateCredentialHead), with no credential value on the command line; without it the command is
      // byte-for-byte today's and exec gets no stdin (acceptance criterion 3). blankToken (the PR-acceptance gate,
      // #658) drops every known platform token key from the injected list too (#726) and deletes the keys written
      // explicitly in gate.env / isolation.env from the plain env (#741, acceptGateEnv): blanking the container
      // level alone stops neither the stdin injection nor the envPrefix path (#720 acceptance review item 1). The
      // filter sits before gateCredentialHead: with the list configured, a platform key outside the full set
      // (GITLAB_TOKEN in a GitHub project's gate.env) survives as a non-managed key, so filtering only without a
      // list would leak.
      const accepted = acceptGateEnv(gateEnv(env, project.gate.env), project.forge.tokenEnv, !!opts.blankToken);
      const plain = accepted.env;
      // 警告只对 gate.env 里写了的键（dropped 已只含值非空的键，isolation.env 同名键删了也不警告）。
      // The warning covers only the keys written in gate.env (dropped already holds only non-empty-valued keys; a
      // same-named isolation.env key is dropped without a warning).
      const dropped = accepted.dropped.filter((key) => project.gate.env?.[key] !== undefined);
      if (dropped.length > 0) console.warn(gateTokenDroppedLine(issueId, dropped));
      // 结果落盘（#922 之一）：podman exec 偶发把 podman 自己的 125 / 255 当门槛退出码返回。每次调用用新的
      // nonce 把命令包进单条 sh：跑前删旧结果文件，跑完把真实退出码写进 worktree 下的结果文件再按原码退出
      // （src/gate-result.ts，.sandcastle/logs/ 不进 diff）。exec 返回 125 / 255 时宿主机读它改判，读不到才重跑。
      // Result file (part of #922): podman exec occasionally returns podman's own 125 / 255 as the gate's exit code.
      // Each call wraps the command in a single sh with a fresh nonce: it deletes the stale result file first, then
      // writes the real exit code into the result file under the worktree before exiting with the original code
      // (src/gate-result.ts; .sandcastle/logs/ never enters the diff). On 125 / 255 the host reads it to revise the
      // verdict, and only an unreadable file reruns the step.
      const bare = `sh -c ${shellQuote(GATE_SCRIPT)} 2>&1`;
      const gateCommand = wrapGate(bare, rel, nonce);
      const cred = gateCredentialHead(plain, opts.blankToken);
      r = await asStage(`gate-${issueId}`, TIMEOUTS.stageS, undefined, () =>
        exec(cred ? `${cred.head} ${gateCommand}` : `${envPrefix(plain)} ${gateCommand}`, cred ? { onLine: progress.onLine, stdin: cred.stdin } : { onLine: progress.onLine }));
    } finally {
      progress.stop();
    }
    // 传了 onLine 后沙箱返回的 stdout 可能只剩末尾一段（podman 只留 64KB），开头的 GATE_TIER 会丢：换成自己累积的完整输出。
    // With onLine passed, the sandbox's stdout may be only a tail (podman keeps 64KB), losing GATE_TIER at the top: use the full output accumulated here instead.
    // provider 没回调 onLine 时（第三方 provider 可能没实现）退回它返回的 stdout。
    // If the provider never called onLine (a third-party provider may not implement it), fall back to the stdout it returned.
    // 兜底的 stdout 也去掉 ANSI 转义码并过脱敏，和 output() 一样是纯文本、不含登记过的敏感值（#237）。
    // Strip ANSI escape codes and redact the fallback stdout too, so it is plain text and free of registered secrets like output() (#237).
    // 门槛进程是被基础设施杀掉的（podman 断连、退出码 125 / 255、podman 断时的 137）：报「没跑成」，抛给 retryTransient 整步重跑，不打「失败」、不进 fix 会话。
    // podman 的连接错误在 r.stderr 里（门槛命令的 2>&1 在容器内）。排队的议题断连时 exec 立刻失败，同样走这里。
    // 这套判断只对 podman 沙箱生效；自定义 sandbox（ECS 等，#569）下门槛不经 podman，非 0 退出按普通门槛失败处理（进 fix 流程），不探测 podman。
    // If infrastructure killed the gate (podman disconnected, exit code 125 / 255, 137 while podman is down): report "didn't run" and throw to retryTransient to rerun the whole step; no "failed", no fix session.
    // podman's connection errors are in r.stderr (the gate command's 2>&1 runs inside the container). A queued ticket whose exec fails at once during a disconnect lands here too.
    // This check only applies to podman sandboxes; under a custom sandbox (ECS etc., #569) the gate doesn't go through podman, so a non-zero exit is an ordinary gate failure (fix flow) with no podman probing.
    const infra = isGateInfraFailure(r.exitCode, r.stderr ?? "", undefined, !project.customSandbox);
    if (infra !== null) {
      // podman 返回 125 / 255 时那不是门槛的退出码：先读 worktree 下的结果文件（#922 之一），读到就按真实
      // 退出码判（0 是不自动合并的通过、非 0 真失败，门槛脚本自己 exit 125 / 255 也算真失败——行为变化见 CHANGELOG）；
      // 文件缺失、nonce 不符、坏内容一律回到基础设施故障路径（fail-closed），打原来的 gateInfraLine。
      // 改判全在 reviseGateExit 一处（main.ts 只按返回值打日志 / 抛 GateInfraError）：unverifiedPass 标记长在
      // 它返回的结果对象上随 r 流动，三个调用方据 gate.unverifiedPass 决定留 PR / 不 push / 当基础设施故障。
      // When podman returned 125 / 255 that wasn't the gate's exit code: read the result file under the worktree
      // first (part of #922) and, once read, judge by the real exit code (0 a pass without auto-merge / non-zero a real failure — a
      // gate script exiting 125 / 255 itself now counts as a real failure too, a behavior change noted in the
      // CHANGELOG). A missing file, nonce mismatch or bad content falls back to the infrastructure-failure path
      // (fail-closed) with the original gateInfraLine. The revision is decided in reviseGateExit alone (main.ts only
      // logs / throws GateInfraError by the return value): the unverifiedPass flag lives on the result object it
      // returns and rides on r, so all three callers decide by gate.unverifiedPass — leave the PR / no push / treat as infrastructure failure.
      const hostDir = opts.hostDir;
      const revised = await reviseGateExit(r, !project.customSandbox,
        hostDir === undefined ? undefined : () => readGateResult(join(hostDir, rel), nonce));
      if (revised === "infra") {
        console.warn(gateInfraLine(issueId, infra));
        throw new GateInfraError(infra);
      }
      console.warn(gateResultLine(issueId, r.exitCode, revised.exitCode));
      r = revised;
    }
    const stdout = progress.output() || redactKnown(stripVTControlCharacters(r.stdout));
    // 门槛依赖的服务连不上（数据库 ECONNREFUSED、DNS 失败等，#54）：同样报「没跑成」，抛给 retryTransient，不进 fix 会话。
    // A service the gate depends on is unreachable (database ECONNREFUSED, DNS failure, etc., #54): likewise "didn't run", thrown to retryTransient, no fix session.
    const envLine = gateEnvError(r.exitCode, stdout, project.gate.envErrorPattern);
    if (envLine !== null) {
      console.warn(gateEnvLine(issueId, envLine));
      throw new GateEnvError(envLine);
    }
    // 资源超限（S09c-1，#289）：门槛命令被内存 / PID / 单条命令时长上限终止（podman.ts 往 stderr 追加的 [sandpipe] 行，
    // 137 + 资源行、124 + commandS 超时行）。不是门槛失败：fix 改代码救不了限额，直接抛出去停掉当前尝试、打 stuck；
    // 第一次门槛和 fix 之后的第二次门槛走同一条路，事件由 landTicket 的失败分支统一记一次。
    // A resource limit (S09c-1, #289): the gate command was killed by the memory / PID / per-command time cap (the [sandpipe]
    // line podman.ts appends to stderr — 137 with a resource line, 124 with a commandS line). Not a gate failure: a fix
    // can't code its way past a cap; thrown straight out to stop this attempt and mark the ticket stuck. The first gate
    // and the post-fix second gate take the same path, and the event is recorded once by landTicket's failure branch.
    const limit = resourceLimitLine(r.stderr ?? "");
    if (limit !== null) {
      console.warn(gateResourceLine(issueId, limit));
      throw new ResourceLimitError(limit);
    }
    const tier = gateTierName(gateTier(stdout));
    const took = duration(Date.now() - started);
    const before = waited > 5_000 ? t(`（之前排队 ${duration(waited)}）`, ` (queued ${duration(waited)} before)`) : "";
    const line = t(`${tier}门槛用时 ${took}${before}`, `${tier} gate took ${took}${before}`);
    console.log(gateDoneLine(issueId, line, r.exitCode === 0, stdout.includes("GATE_FLAKY"), label));
    // unverifiedPass 标记（若有）已随 r 流动（reviseGateExit 挂上去的），这里原样带出。 / The unverifiedPass flag, if any, already rides on r (attached by reviseGateExit) and goes out as is.
    return { ...r, stdout: `${stdout}\nGATE_TIME: ${line}` };
  };
  return queueWithSlot(gateQueue, go, prio, opts.onSlot);
}

// 沙箱建好后显式装依赖（S06c，#242；S06d，#243）：不交给 createSandbox 的 onSandboxReady hook——hook 只接受 shell 字符串，
// 依赖缓存要在 worktree 建好之后、安装之前先在宿主机恢复进 worktree，插不进去。配了 install.cache 时缓存路径从 copyToWorktree
// 剔除，只恢复容器里装出来的包（拷进来的 node_modules 等是宿主机的，可能缺容器平台的原生包）。
// 每装完一次往 env.jsonl 记一条逐沙箱指纹（冷 / 热、缓存键、耗时）并打一行；非零退出抛错（上游会静默丢掉 hook 的结果），由 retryTransient 认临时错误重跑。
// Install dependencies explicitly once the sandbox is ready (S06c, #242; S06d, #243): not via createSandbox's onSandboxReady hook — the hook only takes a shell string,
// and the dependency cache has to be restored into the worktree on the host after it exists but before the install, which doesn't fit. With install.cache configured the
// cached paths are removed from copyToWorktree and only packages installed inside the container are restored (copied node_modules etc. come from the host
// and may lack the container platform's native packages).
// Each install appends a per-sandbox fingerprint record to env.jsonl (cold / hot, the cache key, the duration) and prints a line; a non-zero exit throws (upstream silently dropped the hook's result) and retryTransient reruns the transient ones.
/** worktree 和 BASE_REF 一致：没有领先的提交、git status 干净。读不出来按不一致算。 / The worktree matches BASE_REF: no commits ahead and a clean git status. Unreadable counts as not matching. */
async function pristine(sandbox: Sandbox): Promise<boolean> {
  const ahead = await sandbox.exec(`git rev-list --count ${BASE_REF}..HEAD`).catch(() => undefined);
  const status = await sandbox.exec("git status --porcelain").catch(() => undefined);
  return ahead?.exitCode === 0 && ahead.stdout.trim() === "0" && status?.exitCode === 0 && status.stdout.trim() === "";
}
async function prepareSandbox(sandbox: Sandbox, issueId: string, phase: "build" | "rebase" | "gate" | "accept", tenants: readonly Tenant[] = []): Promise<void> {
  // 上游只在传了 hooks 时才设置 safe.directory（sandbox.run 自己也会设），rebase 的 git merge-base 和门槛都在任何 run 之前就跑 git，去掉 hooks 后得自己补。
  // Upstream sets safe.directory only when hooks are passed (sandbox.run sets it too); rebase's git merge-base and the gate run git before any run, so it must be set here once hooks are gone.
  // 这条幂等（ensureSafeDirectory）：已有这一项就不写 ~/.gitconfig（上游每次 run 无条件 --add，重复行越积越多）；失败会抛出（以前被悄悄吞掉），读配置竞争原地重试。
  // The command is idempotent (ensureSafeDirectory): an existing entry means no ~/.gitconfig write (upstream --adds unconditionally on every run, piling up duplicates); a failure throws now (it used to be swallowed silently), and the config-read race retries in place.
  await ensureSafeDirectory((cmd) => sandbox.exec(cmd));
  // 服务可达检查（S07c、ADR 0011）：宿主机启动时的预检证明不了沙箱网络通，声明了服务就从沙箱内部对每个服务的 host:port
  // 做 TCP 连接（5 秒超时，reachScript 生成的脚本经 shellQuote 进命令行，脚本里没有单引号）。连不上抛 GateEnvError：
  // 文案带 ECONNREFUSED（TRANSIENT / 门槛环境错误认它），按「服务连不上」定时重跑、打 stuck，不进 fix 会话。
  // Service reachability (S07c, ADR 0011): the host-side preflight at startup can't prove the sandbox network works, so with services
  // declared, TCP-connect to each service's host:port from inside the sandbox (5s timeout; the script reachScript generates goes into the
  // command line through shellQuote and contains no single quotes). Unreachable throws GateEnvError: the message carries ECONNREFUSED
  // (matched by TRANSIENT / gate environment errors), so it reruns on a timer and goes stuck like any unreachable gate service — no fix session.
  if (runningServices) {
    // perTicket 实例（S07e）的 host 是容器名（不打别名），target 从本次建好的租户取，沙箱里一样做 TCP 检查。
    // A perTicket instance's host (S07e) is the container name (no alias): its targets come from this run's tenants, and the same TCP check runs for them.
    const targets = [
      ...Object.values(runningServices.containers).map((c) => ({ host: c.host, port: SERVICE_PORTS[c.host] })),
      ...tenants.flatMap((tn) => tn.container === undefined ? [] : [{ host: tn.container, port: SERVICE_PORTS[tn.kind] }]),
    ];
    const probe = await sandbox.exec(`node -e ${shellQuote(reachScript(targets))}`);
    if (probe.exitCode !== 0) {
      throw new GateEnvError(`${M.serviceUnreachable(targets.map((x) => `${x.host}:${x.port}`).join(", "))} ${probe.stderr.trim()}`.trimEnd());
    }
  }
  // 没配置安装命令（decided 评论的选项 A）：跳过执行也不记录——没有「装依赖」这件事，记一条耗时 0 的记录只会给统计添噪声。
  // No install command configured (the decided comment's option A): skip the exec and the record — there is no "install" to time, and a zero-duration record would only add noise.
  if (project.install.onSandboxReady.trim() === "") return;
  // 依赖缓存（S06d，#243）：键按装之前的锁文件算（安装可能改锁文件），记录里的 lockHash 也用这个值；
  // arch / toolchain / lockHash 有一项拿不到就没有键——不恢复、不保存，按冷启动跑（键带 linux 和架构，别的架构天然不命中）。
  // Dependency cache (S06d, #243): the key uses the pre-install lock files (an install may rewrite them), and the record's lockHash uses that same value;
  // with arch, toolchain, or lockHash unavailable there is no key — nothing restored or saved, and the install runs cold (the key carries linux and the arch, so a foreign arch never hits).
  const cached = project.install.cache?.paths;
  const lockHash = lockfileHash(sandbox.worktreePath);
  const key = cached && runEnv.arch && runEnv.toolchain && lockHash
    ? cacheKey({ arch: runEnv.arch, toolchain: runEnv.toolchain, lockHash, config: runEnv.config })
    : undefined;
  // 只从可信的 worktree 存缓存（#263 复核）：缓存键不含分支改过的安装脚本、.npmrc 和 agent 动过的 node_modules，从议题分支存进去会污染之后所有议题的门槛。
  // 所以要同时满足：缓存路径装之前都不存在（这次是全新安装，不是上次会话留下的）、没有领先 BASE_REF 的提交、工作区干净。
  // Save only from a trusted worktree (#263 review): the key doesn't cover install scripts or .npmrc changed on a branch, nor node_modules the agent touched, so saving from a ticket branch would poison every later ticket's gate.
  // So all of these must hold: none of the cached paths existed before the install (a fresh install, not leftovers from an earlier session), no commits ahead of BASE_REF, a clean working tree.
  const trusted = key && cached
    ? cached.every((p) => !existsSync(join(sandbox.worktreePath, p))) && (await pristine(sandbox))
    : false;
  // 命中时先在宿主机复制到新名字，再在沙箱里换位（#361：宿主机原地替换沙箱已读过的目录，容器看到不一致的旧目录项）。换位失败当没命中、冷安装。
  // On a hit, copy to new names on the host, then swap inside the sandbox (#361: replacing a directory in place on the host after the sandbox has read it leaves the container with stale entries). A failed swap counts as a miss and installs cold.
  const staged = key && cached ? stageCache(cacheRoot(process.cwd()), key, sandbox.worktreePath, cached) : null;
  let hit = false;
  if (key && staged !== null) {
    const swapped = await sandbox.exec(swapCommand(staged));
    hit = swapped.exitCode === 0;
    if (!hit) {
      dropStaged(sandbox.worktreePath, staged);
      console.warn(t(`  ⚠ 依赖缓存没换进沙箱（${key}），按冷安装跑：`, `  ⚠ Dependency cache (${key}) couldn't be swapped into the sandbox; running a cold install: `) + `${swapped.stderr}`.trim().slice(0, 300));
    }
  }
  const t0 = Date.now();
  const r = await sandbox.exec(project.install.onSandboxReady);
  // 不给 Error 设 .stderr 属性：会改变 retryTransient 匹配的内容。
  // No .stderr property on the Error: it would change what retryTransient matches.
  const err = installError(r);
  if (err) throw new Error(err);
  if (key && cached && !hit && trusted) saveCache(cacheRoot(process.cwd()), key, sandbox.worktreePath, cached);
  const rec: EnvRecord = {
    kind: "sandbox",
    at: new Date().toISOString(),
    issue: issueId,
    phase,
    lockHash,
    installMs: Date.now() - t0,
    ...cacheFields(cached !== undefined, key, hit),
    ...runEnv,
  };
  recordEnv(rec);
  console.log(installLine(rec));
}
// copyToWorktree 剔除进了缓存的路径（S06d，#243）：宿主机的原生包不能当 Linux 缓存复用；三处 createSandbox（build / rebase / main 检查）传的都是这个常量。
// copyToWorktree minus the cached paths (S06d, #243): host-native packages must not be reused as a Linux cache; all three createSandbox call sites (build / rebase / the main check) pass this same constant.
const copyToWorktree = withoutCached(project.install.copyToWorktree ?? [], project.install.cache?.paths ?? []);

// 按阶段凭据的三个入口（S05d2，#254；deny 也是 S05d5a、#308）：runPolicy.credentials（allow 或 deny 任一）配了之后，凭据从容器级 env 收进按阶段注入——
// 会话（agentFor 的 allowed）、容器级清空（credentialKeysToClear）、门槛命令（gateCredentialHead）。凭据全集按
// forge.tokenEnv 算（GitHub 是 GH_TOKEN、GitLab 是 GITLAB_TOKEN，不写死），值每次现读 sandcastleEnv()，运行中换了
// 凭据下一个会话 / 门槛就用新的（#239 维护者决定：凭据值不得出现在 podman exec 命令行）。
// The three entry points of per-phase credentials (S05d2, #254; deny since S05d5a, #308): once runPolicy.credentials (allow or deny — either) is configured,
// credentials move out of the container-level env into per-phase injection — sessions (agentFor's allowed), container-level
// blanking (credentialKeysToClear) and gate commands (gateCredentialHead). The universe uses forge.tokenEnv (GH_TOKEN on
// GitHub, GITLAB_TOKEN on GitLab — not hardcoded), values are freshly read from sandcastleEnv() each time so credentials
// swapped mid-run are picked up by the next session / gate (decided in #239: no credential value on a podman exec command line).

/**
 * 本阶段允许的凭据键→现读值（S05d2，#254）：键来自 phaseCredentials，值每次现读 sandcastleEnv()；允许了但当前没有
 * 值的键值是 ""，agentFor 对它只 env -u、不注入。不配清单时返回 undefined，agentFor 不收第 6 个参数，
 * 命令行和 stdin 与原来逐字相同（验收标准 3）。例外是 accept（#706、ADR 0017）和 noForgeToken 的会话（#746，
 * 验收冲突补救的解冲突 / 复审）：没配清单也给去掉平台 token 键后的清单，会话不拿任何平台 token——要不要给
 * token 的判定和清单怎么算都在 accept-remedy 的纯函数里（sessionMintsToken / tokenlessCredentials，#746 评审
 * 抽出、测试锁住），这里只转传项目配置。
 * The phase's allowed credential keys → freshly read values (S05d2, #254): keys come from phaseCredentials, values are
 * freshly read from sandcastleEnv() each time; a key allowed but currently without a value maps to "", which agentFor only
 * env -u's rather than injects. Without a list this returns undefined, agentFor takes no 6th argument, and the command
 * line and stdin stay byte-for-byte as before (acceptance criterion 3). accept (#706, ADR 0017) and noForgeToken sessions
 * (#746, the acceptance conflict remedy's resolution / re-review) are the exceptions: they get a list even without one —
 * the known platform token keys removed — since those sessions get no platform token at all; whether to mint and how the
 * list is computed live in accept-remedy's pure functions (sessionMintsToken / tokenlessCredentials, extracted in the
 * #746 review and test-locked), and this only forwards project config.
 */
function allowedCredentials(phase: Phase, noForgeToken?: boolean): Record<string, string> | undefined {
  // tokenless 的会话（sessionMintsToken 判 false：accept、noForgeToken）的清单由纯函数算（#746 评审）：键取全集
  // （没配清单；不走这条的话 .env 里的平台 token 会进会话）或 byPhase[phase]（配了；accept 时仍是
  // byPhase.accept，行为不变），再经 acceptCredentials 无条件去掉 forge 的 token 键和所有已知平台 token 键
  // （PLATFORM_TOKEN_KEYS，#713），agentFor 对它们 env -u。
  // Tokenless sessions (sessionMintsToken says false: accept, noForgeToken) get their list from the pure function
  // (#746 review): the keys are the full set (no list configured; without this path the platform token in .env would
  // reach the session) or byPhase[phase] (configured; accept stays byPhase.accept, behavior unchanged), then
  // acceptCredentials unconditionally drops the forge's token key and every known platform token key
  // (PLATFORM_TOKEN_KEYS, #713), which agentFor env -u's.
  if (!sessionMintsToken(phase, noForgeToken)) {
    return tokenlessCredentials(phase, {
      policy: project.runPolicy,
      universe: credentialUniverse(project.forge.tokenEnv, notifyEnvKeyList),
      tokenEnv: project.forge.tokenEnv,
      env: sandcastleEnv(),
    });
  }
  if (project.runPolicy.credentials === undefined) return undefined;
  const universe = credentialUniverse(project.forge.tokenEnv, notifyEnvKeyList);
  const keys = phaseCredentials(project.runPolicy, universe).byPhase[phase];
  const fresh = sandcastleEnv();
  return Object.fromEntries(keys.map((k) => [k, fresh[k] ?? ""]));
}

/**
 * 容器级 env 额外清空的凭据键（S05d2，#254）：全集里不在 containerKeys（所有阶段都允许的键）里的每一个。
 * install 的 onSandboxReady 由库执行、没有 stdin 注入，只能拿容器级键，所以被任一阶段排除的键只能空串覆盖
 * （库里没法让 .env 的键不进 `podman run -e`），会话和门槛里再 env -u。不配清单时 undefined，容器 env 不变。
 * Credential keys to blank additionally in the container-level env (S05d2, #254): every universe key not among
 * containerKeys (the keys every phase allows). install's onSandboxReady runs inside the library with no stdin injection,
 * so it can only get container-level keys — a key excluded by any phase can only be overridden with an empty string (the
 * library can't keep an .env key out of `podman run -e`); sessions and gates env -u it afterwards. undefined without a
 * list; the container env is unchanged.
 */
function credentialsToClear(): readonly string[] | undefined {
  if (project.runPolicy.credentials === undefined) return undefined;
  const universe = credentialUniverse(project.forge.tokenEnv, notifyEnvKeyList);
  return credentialKeysToClear(universe, phaseCredentials(project.runPolicy, universe).containerKeys);
}

/**
 * 门槛命令的凭据头（S05d2，#254）：配了清单时取 gate 阶段允许的键、现读 sandcastleEnv()，交给 shell.ts 的纯函数
 * gateCredentialCommand（分流规则在那里）；通知 webhook 键算受管、总 env -u、永远不注入。返回的 head 接在裸命令前面、
 * stdin 传给 exec；不配清单时 undefined，调用方照旧拼命令、不给 exec 传 stdin（不配清单时门槛命令与现在逐字一致）。
 * The credential head for gate commands (S05d2, #254): with the list configured, takes the gate phase's allowed keys and
 * freshly read sandcastleEnv() values and hands them to shell.ts's pure gateCredentialCommand (the routing rules live
 * there); the notification webhook key counts as managed, is always env -u'd and never injected. The returned head goes
 * in front of the bare command and the stdin goes to exec; undefined without a list, in which case the caller builds the
 * command as before and passes exec no stdin (without the list the gate command is byte-for-byte today's).
 * blankToken（#658 PR 验收的门槛）：允许的键经 credentials.ts 的 gateCredentialKeys 无条件再去掉全部已知
 * 平台 token 键（forge 的 tokenEnv 加 PLATFORM_TOKEN_KEYS，#726；#720 验收意见 1、#653）——去掉的键在 head 的
 * env -u 行里、不进 stdin，PR 合进 base 的门槛代码拿不到平台 token；普通门槛不传，键逐字不变。
 * blankToken (the PR-acceptance gate, #658): the allowed keys go through gateCredentialKeys in credentials.ts,
 * which unconditionally drops every known platform token key (the forge's tokenEnv plus PLATFORM_TOKEN_KEYS, #726;
 * #720 acceptance review item 1, #653) — a dropped key lands in the head's env -u line, never in stdin, so the
 * PR-merged-into-base gate code gets no platform token; ordinary gates pass no blankToken and keep byte-for-byte
 * keys.
 */
function gateCredentialHead(plain: Record<string, string>, blankToken = false): { head: string; stdin: string } | undefined {
  if (project.runPolicy.credentials === undefined) return undefined;
  const exclude = notifyEnvKeyList;
  const universe = credentialUniverse(project.forge.tokenEnv, exclude);
  return gateCredentialCommand(plain, universe, gateCredentialKeys(project.runPolicy, universe, project.forge.tokenEnv, blankToken), sandcastleEnv(), exclude);
}

// createSandbox 里的 sandbox.run 不使用 agent provider 的 env，只有容器启动时 podman({env}) 的 env
// 才进得了 agent 的 shell，所以测试库连接与上下文预算都在这里注入。
// 解析出的 .env（sandcastleEnv，跟 SANDCASTLE_PROJECT_DIR 走）也在这里显式并进去（#1258）：上游只读写死的 <repo>/.sandcastle/.env，
// .env 外置时容器里会拿不到 GH_TOKEN 和档案的 ${VAR}；合并顺序见 models.ts 的 sandboxProviderEnv，清空排在它后面。
// The resolved .env (sandcastleEnv, following SANDCASTLE_PROJECT_DIR) is merged in explicitly here too (#1258): upstream only
// reads the hard-coded <repo>/.sandcastle/.env, so an external .env would leave GH_TOKEN and profiles' ${VAR}s out of the
// container; see models.ts's sandboxProviderEnv for the merge order, with clearing placed after it.
// Claude 凭据在这里清空（覆盖 .env 里的值）：容器级 env 对同一个容器里的所有会话都可见，
// 别家档案的会话不能有；Claude 档案的会话由 agentFor 从 stdin 按会话送进去（models.ts）。
// 通知 webhook 的 URL 同样清空：它是宿主机用的凭据（ADR 0004），agent 不需要也拿不到；多目标推送（#1013）把这个
// 清空扩到 notify.targets 每个目标的 URL 和飞书签名密钥变量（notifyEnvKeyList）。
// 配了 agentApp 时 GH_TOKEN 也清空（#188）：.env 里残留的旧 token 进不了容器，会话用的 App 安装 token 由 agentFor 按会话给。
// 配了清单时（S05d2，#254）被任一阶段排除的键也在这里清空（credentialsToClear），会话和门槛按阶段从 stdin 拿回允许的键。
// ECS 沙箱多注入 GH_REPO（#573，企业版再加 GH_HOST）：任务里的 origin 是 syncIn 的 bundle，没有它 gh 定位不到本仓库
// （ghRepoEnv 只在 ECS + github 时非空，Podman 不变；它不碰凭据键，放在清空之后）。
// Claude credentials are cleared here (overriding the values from .env): the container-level env is visible to every session
// in that container and other vendors' sessions must not have them; agentFor hands them to Claude profiles' sessions over stdin, per session (models.ts).
// The notification webhook URL is cleared the same way: it's a host-side credential (ADR 0004) the agent neither needs nor can have;
// multi-target push (#1013) extends that to every notify.targets entry's URL and Feishu signing-secret variable (notifyEnvKeyList).
// With agentApp configured, GH_TOKEN is cleared too (#188): an old token left in .env never enters the container, and the session's
// App installation token comes from agentFor, per session. With the list configured (S05d2, #254), keys excluded by any phase
// are cleared here too (credentialsToClear); sessions and gates get the allowed keys back over stdin, per phase.
// An ECS sandbox additionally gets GH_REPO (#573, plus GH_HOST on an enterprise host): origin inside the task is the
// syncIn bundle, and without it gh can't locate this repository (ghRepoEnv is non-empty only for ECS + github, so Podman
// is unchanged; it touches no credential keys, hence placed after the clearing).
// 工厂（factory）默认是项目自己的沙箱；冲突补救（#761）传 project.remedySandbox 覆盖成按会话强制 minimal 挂载的
// 那个。ECS 一侧仍按 project.sandbox 判断（标记打在它的包装层上），远端一侧看实际被调用的 factory（passesIssue，
// sandbox-issue.ts）：补救只在非自定义沙箱项目发生（customSandbox 被 shouldRemedy 挡下），补救工厂是默认 Podman
// 工厂、不带回收口，这条路径上照旧不传。
// The factory defaults to the project's own sandbox; the conflict remedy (#761) passes project.remedySandbox to
// override with the one forcing minimal mounts per session. The ECS side still judges by project.sandbox (the marker
// sits on its wrapper) while the remote side reads the factory actually called (passesIssue in sandbox-issue.ts): the
// remedy only happens on non-custom-sandbox projects (customSandbox is gated by shouldRemedy), whose remedy factory is
// the default Podman one with no reclaim port — nothing is passed there as before.
const sandboxFor = (env: Record<string, string>, issue?: string, factory: typeof project.sandbox = project.sandbox) => {
  const merged = sandboxProviderEnv({
    base: claudeEnv, env, agentApp: project.agentApp !== undefined, clear: credentialsToClear(),
    after: ghRepoEnv(ecsInfoOf(project.sandbox) !== undefined, project.forge.name, ghRepo), notifyKeys: notifyEnvKeyList,
  });
  // 议题号（#545）在沙箱带 ECS 标记（进 RunTask 的 sandpipe.issue 标签，供 `sandpipe preview` 反查）或者工厂带远端回收口
  // （#1257，进 Daytona 这类远端沙箱的 sandpipe.issue 标签，供 `sandpipe gc` 判回收）时作为第二参数传下去：
  // 用户自定义的普通工厂不认识第二参数，别的沙箱塞了也没人读。
  // The issue number (#545) goes down as the second argument when the sandbox carries the ECS marker (it feeds
  // RunTask's sandpipe.issue tag, for `sandpipe preview` to look the task up) or the factory the remote-reclaim port
  // (#1257; it stamps Daytona-style remote sandboxes' sandpipe.issue tag for `sandpipe gc` to judge reclaiming): a
  // user's plain custom factory doesn't know the second argument, and nothing else reads it.
  return passesIssue(project.sandbox, factory, issue) ? factory(merged, { issue }) : factory(merged);
};

// ---------------------------------------------------------------------------
// Host helpers
// ---------------------------------------------------------------------------

// sh / trySh / gitRemote 在 shell.ts。 / sh / trySh / gitRemote are in shell.ts.
// 沙箱和落地里的临时错误重跑（retryTransient、PODMAN_TRANSIENT）在 lifecycle.ts。 / The transient-error rerun for sandboxes and landing (retryTransient, PODMAN_TRANSIENT) is in lifecycle.ts.

/**
 * 关沙箱：podman 断连时 `podman rm` 会失败，只打一行警告，不让它盖掉门槛结果、也不跳过后面的清理；残留的容器交给每次调度的孤儿清理。
 * Close a sandbox: `podman rm` fails while podman is disconnected; only print a warning so it neither masks the gate result nor skips the cleanup after it; leftover containers are left to the orphan cleanup on every pass.
 */
async function closeQuietly(issueId: string, close: () => Promise<unknown>) {
  try {
    await close();
  } catch (e) {
    console.warn(t(`  ⚠ #${issueId} 关沙箱失败（${errorLine(e)}），残留容器下次调度清理`, `  ⚠ #${issueId} closing the sandbox failed (${errorLine(e)}); leftover containers are cleaned up on the next pass`));
  }
}

/**
 * 带全部 `include` 标签、不带任何 `exclude` 标签的 open 议题（排除的标签在本地过滤）。
 * Open tickets with every `include` label and none of the `exclude` labels (exclusions are filtered locally).
 */
type ListedIssue = ForgeIssue;
// 仓库级标签（#370、ADR 0014）：main-broken、flaky 是全仓库的议题，不受分议题范围限制，任何控制进程都可以处理。
// Repo-wide labels (#370, ADR 0014): main-broken and flaky belong to the whole repository, exempt from per-person
// scoping; any control process may handle them.
const REPO_WIDE_LABELS = [LABEL.mainBroken, LABEL.flaky];
/**
 * 本轮调度拉到的、还带着 stuck 标签的议题号（#1011，催办扫描的 stillOpen 用）：plan 从 picked 列表现算——那份列表
 * 本来就查（#524，splitPicked 在本地按标签分），不多调 forge。undefined 表示本轮还没拉过议题（进程刚起），催办判定
 * 拿不到信息、按仍未处理；列表经过范围过滤（listIssues 的口径），范围外的议题不在其中、也会按已处理不再催——范围
 * 改动是唯一到不了的角落，可接受（催办间隔本身是 24 小时）。
 * The numbers still carrying the stuck label among the tickets this pass listed (#1011, feeds the reminder scan's
 * stillOpen): plan computes it from the picked listing — that listing is fetched anyway (#524, splitPicked splits it
 * locally by label), so no extra forge call. undefined means this pass hasn't listed tickets yet (the process just
 * started) and the reminder judgment has no information, so it counts as unhandled; the listing is scope-filtered
 * (listIssues's terms), so out-of-scope tickets are missing from it and count as handled too — a scope change is the
 * only corner this can't reach, acceptable (reminder spacing is 24 hours anyway).
 */
let stuckSeen: ReadonlySet<string> | undefined;
/**
 * 同一份 picked 列表里还带着 pr-open 标签的议题号（#1015，prAwaitingMerge 催办的 stillOpen 用）：口径和 stuckSeen
 * 一致——undefined 表示本轮还没拉过议题（进程刚起），催办判定拿不到信息、按仍未处理；PR 合并、议题关闭后标签
 * 被摘（或议题不在列表里），下一轮就不在集合中、按已处理，催办条目被 dueReminders 删掉。
 * The numbers still carrying the pr-open label in the same picked listing (#1015, feeds prAwaitingMerge reminders'
 * stillOpen): the same terms as stuckSeen — undefined means this pass hasn't listed tickets yet (the process just
 * started) and the reminder judgment has no information, so it counts as unhandled; once the PR merges or the ticket
 * closes the label comes off (or the ticket drops out of the listing), so the next pass misses it from the set, it
 * counts as handled, and dueReminders deletes the tracking entry.
 */
let prOpenSeen: ReadonlySet<string> | undefined;
const listIssues = (include: string[], exclude: string[] = []): ListedIssue[] =>
  closedThisRun.filterOpen(
    issueListCache
      // 同一轮同一组 include 标签只查一次 forge（#872）；exclude、范围过滤和 closedThisRun 照旧在缓存之后做，
      // 缓存的是 forge 原始结果。
      // One forge query per include-label set per pass (#872); exclude, scope filtering and closedThisRun stay after
      // the cache, which stores the forge's raw result.
      .get(include, () => forge.listOpenIssues(include))
      // 排除的标签照旧在本地过滤；范围外的议题从这里就不再出现——不 prep、不评论、不加减标签（#370、ADR 0014）
      // Excluded labels still filter locally; out-of-scope tickets drop out here — no prep, no comments, no label changes (#370, ADR 0014)
      .filter((issue) => !issue.labels.some((label) => exclude.includes(label)))
      .filter((issue) => listedInScope(SCOPE, issue, include, REPO_WIDE_LABELS)),
    // 本次运行里已合并 / 已认定关闭的议题不再出现（#519）：`closes #n` 异步关议题时 forge 列表有滞后，plan 的
    // candidates、toPrep、resume-merging / newlySplit 的列议题都经过这里，一处生效。
    // Tickets merged / confirmed closed during this run drop out here (#519): the forge's listing lags while `closes #n`
    // closes asynchronously; plan's candidates, toPrep and the resume-merging / newlySplit listings all flow through
    // here, so one filter covers them all.
  );

/** 议题作者可不可信（查权限按登录名缓存 1 小时，见 trust.ts）。agent 身份（agentLogin）例外：即使是 bot 也不可信（#190）。 / Whether a ticket's author is trusted (permission lookups cached per login for an hour; see trust.ts). The agent identity (agentLogin) is the exception: never trusted, even as a bot (#190). */
const isTrustedAuthor = createTrust({ permission: (l) => forge.repoPermission(l), trustedAuthors: project.trustedAuthors, agentLogin: project.agentLogin });

/**
 * 只留宿主机身份写的评论正文（#189）：评审已过、reprep、限额等待这三个标记都是宿主机写的，别的可信作者
 * 写的（agent 身份、有 write 权限的人）都不再采纳——agent 用的 token 能评论，再认它的就会绕过评审。
 * viewerLogin 出错照旧抛出，调用方用 attempt 接住。
 * Keep only comment bodies written by the host identity (#189): the review-passed, reprep and limit-wait markers are
 * all written by the host, and no other trusted author's (the agent's identity, people with write access) counts any
 * more — the agent's token can comment, so honouring it would skip review. viewerLogin errors propagate; callers catch them with attempt.
 */
const hostBodies = (comments: readonly ForgeComment[]) => bodiesBy(comments, [forge.viewerLogin()]);

/**
 * 代拍板标记另认 agent 身份（#189）：DECIDED_MARK 是 agent 写的。GitHub REST 返回的 App 评论作者是
 * `name[bot]`，而 botLogin 配置里可能没写后缀，所以两种都认（登录名统一小写，agentLogin 在 profile 里已转过）。
 * The decision marker additionally honours the agent's identity (#189): DECIDED_MARK is written by the agent. GitHub
 * REST reports an App comment's author as `name[bot]`, while the configured botLogin may lack the suffix, so both count
 * (logins are lowercased; agentLogin already is in profile.ts).
 */
const agentLogins = agentLoginVariants(project.agentLogin);
const decidedBodies = (comments: readonly ForgeComment[]) => bodiesBy(comments, [forge.viewerLogin(), ...agentLogins]);

// ---------------------------------------------------------------------------
// Plan：确定性计算，不交给 agent（planner agent 曾把「同文件只留编号小的」比反）
// Plan: deterministic, not left to an agent (a planner agent once inverted "keep the lower number when files clash")
// ---------------------------------------------------------------------------

/**
 * 议题的状态，每次调度开头清空（blocker 可能在两次调度之间被合并）。
 * State of tickets, cleared at the start of every pass (blockers may be merged between passes).
 */
const issueStates = new Map<number, IssueState>();
function issueState(n: number): IssueState {
  if (!issueStates.has(n)) {
    const r = attempt(() => forge.issueState(String(n)));
    issueStates.set(n, r.ok ? r.value : "open"); // 查询出错时当作 open，宁可少做 / treat as open when the lookup fails, preferring to do less
  }
  return issueStates.get(n)!;
}
const isOpen = (n: number) => issueState(n) === "open";

/**
 * 最后一次调度里被还开着的 blocker 挡住的议题（议题号 → blocker 议题号），每次调度开头清空。一个议题都没开工就空转退出时用来说明原因。
 * Tickets blocked by still-open blockers in the last pass (ticket → blocker numbers), cleared at the start of every pass. Used to explain an idle exit when no ticket was ever started.
 */
const waitingOn = new Map<number, number[]>();

/**
 * 被依赖议题的已合并 PR（议题号 → PR；null 是查过、确定没有）：plan 一轮跑两次（prep 里 quiet 一次、正式一次），
 * 查询结果按议题号缓存，同一轮不重复调 forge；每轮调度开头清空。
 * The dependency's merged PR (ticket → PR; null means looked up and none found): plan runs twice a pass (once
 * quiet inside prep, once for real), so lookups are cached per ticket and the forge isn't called twice per pass;
 * cleared at the start of every pass.
 */
const blockerPrCache = new Map<number, ForgePr | null>();

/**
 * 本轮已 fetch 过的目标分支（依赖只认同一目标分支或 baseBranch 上的合并，#601）：plan 一轮跑两次、每个非
 * base 的目标判断前都要 fetch 一次，记在这里去重；每轮调度开头清空（本轮只保证 fetch 过 base）。
 * Target branches already fetched this pass (a dependency counts only on the same target branch or the baseBranch,
 * #601): plan runs twice a pass and each non-base target needs one fetch before judging, deduplicated here; cleared
 * at the start of every pass (only base is guaranteed fetched this pass).
 */
const fetchedTargets = new Set<string>();

/**
 * 最后一轮调度的队列（#395）：plan 非 quiet 调用时更新为 candidates 里没在跑、没开工的议题号，主循环每轮写进指标文件；
 * 队列只有控制进程知道，本地文件里查不到（ADR 0009：metrics 是派生视图）。还没调度过时是空数组（按「没有」）。
 * The queue as of the last scheduling pass (#395): plan's non-quiet call updates it to the candidates neither running nor
 * started, and the main loop writes it into the metrics files each pass; the queue is known only to the control process and
 * isn't in any local file (ADR 0009: metrics are a derived view). Before the first pass it's an empty array ("none").
 */
let lastQueued: string[] = [];

/**
 * 最近一轮非 quiet 调度的队列快照（#687）：plan 在轮末经 rec.done 收出，writeMetricsPass 每轮经 refreshRunning
 * 刷新 running 后写进 queue.json。quiet 探测不覆盖它（一轮会跑多次，不代表调度）；plan 抛错时快照沿用上一轮。
 * The latest non-quiet scheduling pass's queue snapshot (#687): plan collects it through rec.done at the end of the
 * pass and writeMetricsPass writes it to queue.json each pass, refreshing running through refreshRunning. Quiet
 * probes never overwrite it (they run several times a pass and stand for no scheduling); when plan throws the
 * snapshot stays at last pass's.
 */
let lastQueueSnapshot: QueueSnapshot | undefined;

/**
 * 最近一次真正写进 queue.json 的快照（#1196 之一）：两个写盘点（refreshRunning 的每轮刷新与 markLimit 的限额
 * 轮）先套 carrySince——runningSince 沿用上一份写出去的快照、首次出现取本份 at——再赋到这里并写盘。它镜像的是
 * 文件内容，与 lastQueueSnapshot 各管各的：markLimit 的结果仍然不赋回 lastQueueSnapshot（#907），但写出去的
 * 就得记着，否则下一轮的沿用基准会错。控制器重启后为空、不从磁盘补：基准偏晚只会让行照旧显示在跑（fail-closed）。
 * The latest snapshot actually written to queue.json (#1196's part one): both write sites (refreshRunning's
 * per-pass refresh and markLimit's limit pass) apply carrySince first — runningSince carries over from the
 * previously written snapshot, this snapshot's at when first seen — then assign here and write. It mirrors the
 * file and is separate from lastQueueSnapshot: markLimit's result is still never assigned back to
 * lastQueueSnapshot (#907), but what was written must be remembered or the next pass's carry baseline goes wrong.
 * Empty after a controller restart and never backfilled from disk: a too-late baseline only keeps the row showing
 * as running (fail-closed).
 */
let lastWrittenQueue: QueueSnapshot | undefined;

/** `## Blocked by` 里还没关的议题。 / Tickets in `## Blocked by` that are still open. */
const openBlockers = (body: string) => blockersOf(body).filter(isOpen);

/** `## Blocked by` 里平台确认不存在的议题。 / Tickets in `## Blocked by` that the forge confirms don't exist. */
const missingBlockers = (body: string) => blockersOf(body).filter((n) => issueState(n) === "missing");

/**
 * blocker 不存在的议题：打印原因，打 stuck 并留言；人改好 Blocked by、去掉 stuck 后照常调度。
 * Tickets whose blocker doesn't exist: log why, label stuck and comment; once a human fixes Blocked by and removes stuck, scheduling resumes.
 */
function stuckOnMissing(issue: { number: number }, missing: number[]) {
  const refs = missing.map((n) => `#${n}`);
  console.log(
    t(
      `  跳过 #${issue.number}：blocker ${refs.join("、")} 不存在或无权访问`,
      `  Skipping #${issue.number}: blocker ${refs.join(", ")} doesn't exist or isn't accessible`,
    ),
  );
  // 发生在调度阶段，不是默认的 land（S09b，#274）；blocker 不存在是流水线按规则挡下，归 policy。
  // This happens while scheduling, not the default land (S09b, #274); a missing blocker is the pipeline holding by rule, so policy.
  const r = attempt(() => markStuck(String(issue.number), M.missingBlocker(M.list(refs), LABEL.stuck), { phase: "schedule", class: "policy" }));
  if (!r.ok) console.warn(t(`  ⚠ #${issue.number} 打 ${LABEL.stuck} 失败：`, `  ⚠ Labelling #${issue.number} ${LABEL.stuck} failed: `) + r.out.slice(0, 200));
}

/**
 * 作者不可信、又没有 trusted 标签的议题：打 needs-triage、评论一次，返回 true 表示已挡住（调用方 continue）。
 * 带了 trusted 标签、但标签不是宿主机身份或有写权限的人打的（agent 打的不算，#190）：一样挡住、评论另一条文案。
 * 打了 needs-triage 的议题下次从候选里排除，所以不会重复评论。quiet 时只跳过，不打标签、不评论。
 * 查权限、查打标签的人（#197）出错只警告、按失败的步骤写明、这一轮跳过，不打标签。
 * Tickets whose author isn't trusted and that lack the trusted label: label needs-triage and comment once; returns true when held (the caller continues).
 * Tickets carrying the trusted label but not from the host identity or someone with write access (the agent's doesn't count, #190) are held the same way, with a different comment.
 * Tickets labelled needs-triage are excluded from candidates next time, so the comment isn't repeated. When quiet, only skip: no label, no comment.
 * A failed lookup of either step — the author's permission or who applied the trusted label (#197) — only warns (naming that step) and skips the ticket this pass, without labelling it.
 */
function holdUntrusted(issue: ListedIssue, quiet = false): boolean {
  // 判定顺序（#197）：先查作者（isTrustedAuthor，按登录名缓存），可信直接放行，不看标签；作者不可信且带 trusted 标签时
  // 才查打标签的人（#190）——timeline 里最近一次打这个标签的人，只有宿主机身份或有 admin / write 权限的人打的才生效。
  // 失败日志按失败的是哪一步分开写：stage 在 labelOk 进门时置成 "label"，外层 attempt 失败时照它选文案；抛错照旧按挡住处理。
  // Order of checks (#197): the author first (isTrustedAuthor, cached per login) — trusted passes outright, label unseen;
  // an untrusted author carrying trusted is then judged by who applied it (#190) — the last labeller in the timeline,
  // only the host identity or someone with admin / write counts. The failure log names the step that failed: stage is set
  // to "label" on entering labelOk, and the outer attempt picks the message from it; errors still fail closed as holds.
  // stage 用对象持有而不是 let：let 的联合类型会被流分析收窄、闭包里的赋值追不到，属性收窄才会被中间的函数调用打散。
  // stage lives on an object rather than a let: flow analysis narrows a let's union and can't see the closure's assignment, while property narrowing is reset by the intervening call.
  const id = String(issue.number);
  const labelledTrusted = issue.labels.includes(LABEL.trusted);
  const stage: { at: "author" | "label" } = { at: "author" };
  const check = attempt(() =>
    needsHold(issue, LABEL.trusted, isTrustedAuthor, () => {
      stage.at = "label";
      return (
        forge.labelActor === undefined ||
        labelActorOk(forge.labelActor(id, LABEL.trusted), {
          agentLogin: project.agentLogin,
          viewerLogin: () => forge.viewerLogin(),
          permission: (l) => forge.repoPermission(l),
        })
      );
    }),
  );
  if (!check.ok) {
    if (!quiet)
      console.warn(
        (stage.at === "label"
          ? t(
              `  ⚠ 跳过 #${issue.number}：查 #${issue.number} 的 ${LABEL.trusted} 是谁打的失败：`,
              `  ⚠ Skipping #${issue.number}: looking up who added ${LABEL.trusted} on #${issue.number} failed: `,
            )
          : t(
              `  ⚠ 跳过 #${issue.number}：查作者 ${issue.author.login} 的权限失败：`,
              `  ⚠ Skipping #${issue.number}: looking up author ${issue.author.login}'s permission failed: `,
            )) + check.out.slice(0, 200),
      );
    return true;
  }
  if (!check.value) return false;
  if (quiet) {
    // 安静模式（plan 的预检：prep 循环里数够不够可开工的议题）不打标签、不评论，但原因要留一行（#1393）：
    // 以前这里直接 return，被挡下时终端上什么都没有。经去重，同一张票只打一次。
    // Quiet mode (plan's pre-check counting startable tickets for the prep loop) labels and comments nothing, but
    // the reason still gets a line (#1393): this used to return outright, leaving nothing on the terminal when a
    // ticket was held. Deduped, so once per ticket.
    skipLog(issue.number, M.skipUntrustedPlan(issue.number, LABEL.trusted));
    return true;
  }
  console.log(
    labelledTrusted
      ? M.untrustedLabelActor(issue.number, LABEL.needsTriage, LABEL.trusted)
      : t(
          `  跳过 #${issue.number}：作者 ${issue.author.login} 没有写权限，打 ${LABEL.needsTriage} 等人确认`,
          `  Skipping #${issue.number}: author ${issue.author.login} lacks write access; labelling ${LABEL.needsTriage} for a maintainer to confirm`,
        ),
  );
  attempt(() => forge.ensureLabel(LABEL.needsTriage, "d876e3", M.needsTriageLabelDesc));
  attempt(() => forge.ensureLabel(LABEL.trusted, "0e8a16", M.trustedLabelDesc));
  // 先打标签再评论：标签没打上就不评论（下一轮重来），免得每轮重复评论；评论失败只警告，不再补。
  // Label first, then comment: no comment when labelling fails (retried next pass), so comments never repeat; a failed comment only warns and isn't retried.
  const labelled = attempt(() => forge.addLabel(id, LABEL.needsTriage));
  if (!labelled.ok) {
    console.warn(t(`  ⚠ #${issue.number} 打 ${LABEL.needsTriage} 失败：`, `  ⚠ Labelling #${issue.number} ${LABEL.needsTriage} failed: `) + labelled.out.slice(0, 200));
    return true;
  }
  // 标签打上才发通知（#1015）：标签失败提前 return 的不发，下一轮重打成功再发；去重交给 notify-policy（同一议题同一事件每 dedupeMinutes 一条）。
  // The notification goes out only once the label is on (#1015): a failed label returns early and sends nothing — the next pass retries it and sends then; dedup is notify-policy's job (one per ticket per event per dedupeMinutes).
  void notifier({ event: "needsTriage", issue: id, url: forge.issueUrl?.(id), reason: M.notifyNeedsTriage(issue.author.login) });
  const body = labelledTrusted ? M.untrustedLabelComment(LABEL.needsTriage, LABEL.trusted) : M.untrustedAuthor(issue.author.login, LABEL.needsTriage, LABEL.trusted);
  const commented = attempt(() => forge.commentIssue(id, body));
  if (!commented.ok) console.warn(t(`  ⚠ #${issue.number} 评论失败：`, `  ⚠ Commenting on #${issue.number} failed: `) + commented.out.slice(0, 200));
  return true;
}

/**
 * 拆过的父议题：prep 拆议题时去掉父议题的 Sandcastle，正文加 `## Split into`，之后没人管它，
 * 被它 block 的议题就一直排不上（2026-11-04 #381 的子议题 #389、#390 都合并了，#382 仍在等 #381）。
 * 每次调度开头查不带 Sandcastle、有 `## Split into` 的 open 议题，子议题全关了还要核对场景与遗留待办（#766，
 * 判定在 parentCloseVerdict）：没有 `## Scenario` 的旧父议题照旧关（ADR 0013）；可关才勾上清单、关掉父议题、
 * 摘掉拦下时可能打的 ready-for-human，不可关就保持打开、打 ready-for-human、按 PARENT_HELD_MARK 评论一次——
 * 这一次查询走搜索限流，和已关闭议题的标签清理共用一个时间戳、节流成每 30 分钟一次（#861，#867）。
 * 「上下文不够」那种父议题保留 Sandcastle、由自己的 PR 关，不在这里处理。平台出错只打警告。
 * Split parents: when prep splits a ticket it removes Sandcastle from the parent and adds `## Split into` to its body; nobody tends it afterwards,
 * so tickets it blocks never get scheduled (2026-11-04: #381's children #389 and #390 were both merged, yet #382 still waited on #381).
 * At the start of every pass, find open tickets without Sandcastle that have `## Split into`; when all children are closed the scenario and
 * leftover todos are checked too (#766, verdict by parentCloseVerdict): legacy parents without `## Scenario` close as before (ADR 0013);
 * closeable ones tick the list, close the parent and drop a ready-for-human label a hold may have added; otherwise the parent stays open,
 * gets ready-for-human and one comment per PARENT_HELD_MARK. The listSplitParents call hits the search rate limit, so it shares one
 * timestamp with the closed-ticket label sweep and is throttled to once per 30 minutes (#861, #867).
 * Parents split for "not enough context" keep Sandcastle and are closed by their own PR, so they aren't handled here. Forge errors only warn.
 */
function closeFinishedParents() {
  const parents = attempt(() => forge.listSplitParents(LABEL.picked));
  if (!parents.ok) {
    console.warn(t("  ⚠ 查拆过的父议题失败：", "  ⚠ Listing split parent tickets failed: ") + parents.out.slice(0, 200));
    return;
  }
  for (const parent of parents.value) {
    const children = splitChildren(parent.body);
    if (children.length === 0 || children.some(isOpen)) continue;
    // 关父议题前先核对场景与遗留待办（#766）：评论正文先过滤成可信作者的（isTrustedAuthor 同步、查权限出错会抛），
    // 任一步失败就跳过这个父议题——不关、不评论，下一轮重来（fail-closed）。
    // Check the scenario and leftover todos before closing (#766): filter comment bodies down to trusted authors'
    // first (isTrustedAuthor is sync but throws when a permission lookup fails); on either failure skip this parent —
    // no close, no comment, retried next pass (fail-closed).
    const comments = attempt(() => forge.issueComments(String(parent.number)));
    if (!comments.ok) {
      console.warn(t(`  ⚠ 跳过父议题 #${parent.number}：查评论失败：`, `  ⚠ Skipping parent #${parent.number}: listing comments failed: `) + comments.out.slice(0, 200));
      continue;
    }
    const trusted = attempt(() => comments.value.filter((c) => isTrustedAuthor(c.author)).map((c) => c.body));
    if (!trusted.ok) {
      console.warn(t(`  ⚠ 跳过父议题 #${parent.number}：查评论作者权限失败：`, `  ⚠ Skipping parent #${parent.number}: checking comment authors' permission failed: `) + trusted.out.slice(0, 200));
      continue;
    }
    const verdict = parentCloseVerdict(parent.body, trusted.value, issueState);
    if (!verdict.close) {
      // listSplitParents 拿不到标签，无条件去打；失败下一轮重试 / listSplitParents can't fetch labels, so apply unconditionally; a failure retries next pass
      const labelled = attempt(() => forge.addLabel(String(parent.number), LABEL.readyForHuman));
      if (!labelled.ok) console.warn(t(`  ⚠ 父议题 #${parent.number} 打 ${LABEL.readyForHuman} 失败：`, `  ⚠ Labelling parent #${parent.number} ${LABEL.readyForHuman} failed: `) + labelled.out.slice(0, 200));
      // 只评论一次：宿主机评论里已有带标记的就不再发（评论去重靠标记，见 PARENT_HELD_MARK）。
      // Comment once: skipped when a host comment already carries the marker (dedupe via PARENT_HELD_MARK).
      const commented = attempt(() => {
        if (hostBodies(comments.value).some((b) => b.startsWith(PARENT_HELD_MARK))) return;
        forge.commentIssue(String(parent.number), `${PARENT_HELD_MARK}\n${M.parentHeld(verdict.reasons)}`);
      });
      if (!commented.ok) console.warn(t(`  ⚠ 父议题 #${parent.number} 拦下评论失败：`, `  ⚠ Commenting on held parent #${parent.number} failed: `) + commented.out.slice(0, 200));
      continue;
    }
    if (verdict.legacy) console.warn(t(`  ⚠ 父议题 #${parent.number} 没有 ## Scenario 一节，按旧规则只看子议题关闭（兼容改动前拆的父议题）`, `  ⚠ Parent #${parent.number} has no ## Scenario section; closing by the legacy children-only rule (parents split before the change)`));
    const body = parent.body.replace(/^(\s*[-*]\s*)\[ \](?=\s*#\d+)/gm, "$1[x]");
    const refs = children.map((n) => `#${n}`);
    if (body !== parent.body) attempt(() => forge.editIssueBody(String(parent.number), body));
    const closed = attempt(() => forge.closeIssue(String(parent.number), M.parentClosed(M.list(refs))));
    const list = refs.join(t("、", ", "));
    if (closed.ok) {
      issueStates.set(parent.number, "closed");
      console.log(t(`  ✓ 父议题 #${parent.number} 的子议题 ${list} 都已关闭，已关闭父议题`, `  ✓ Children ${list} of #${parent.number} are all closed; closed the parent`));
      // 关成功后摘掉之前拦下时可能打的 ready-for-human；listSplitParents 拿不到标签只能无条件去，失败忽略
      // （列表索引滞后时标签查询也可能失败，父议题已关、下一轮不再出现）。
      // After closing, drop the ready-for-human label a hold may have added; listSplitParents can't fetch labels so
      // remove unconditionally, failures ignored (the index may lag and the label query fail — the parent is closed
      // and won't appear again next pass).
      attempt(() => forge.removeLabel(String(parent.number), LABEL.readyForHuman));
    } else {
      console.warn(t(`  ⚠ 关闭父议题 #${parent.number} 失败：`, `  ⚠ Closing parent #${parent.number} failed: `) + closed.out.slice(0, 200));
    }
  }
}

/**
 * prep 拆出的子议题由宿主机背书（#198）：子议题是 agent 在沙箱里开的，配了 agentLogin 后作者是 agent 身份，
 * 下一次调度的可信判定会把它们挡住（needs-triage）。prep 会话结束后重新读 open 议题，找到父议题的
 * `## Split into`，对每个 open、作者是 agent 身份、`## Parent` 段里任一 `#n` 等于父议题（孙议题先写祖父议题号也算，#548）、
 * 还没带 trusted 标签的子议题，用宿主机自己的身份打 trusted——父议题在这次 prep 前已通过可信判定（holdUntrusted 没挡），labelActorOk
 * 认宿主机打的标签，子议题照常调度。判定在 childrenToEndorse（guide.ts，有测试）。
 * 不用 listSplitParents 找父议题：它走搜索索引，prep 刚改的正文可能还搜不到；「上下文不够」那种父议题
 * 保留了 Sandcastle，会被 withoutLabel 排除。每步失败只警告：背书漏了的话子议题下一轮会被打
 * needs-triage 等人确认，可接受的降级。
 * The host endorses prep's split children (#198): they are opened by the agent in the sandbox, so with agentLogin
 * configured their author is the agent identity and the next pass's trust check would hold them (needs-triage).
 * After the prep session, re-read the open tickets, find the parent's `## Split into`, and for every child that is
 * open, authored by the agent identity, whose `## Parent` section mentions the parent (a grandchild naming the
 * grandparent first still counts, #548) and that doesn't carry the trusted label yet, apply trusted as the host identity — the parent already passed the trust check before this prep
 * (holdUntrusted didn't hold it), and labelActorOk honours host-applied labels, so the children stay schedulable.
 * The decision lives in childrenToEndorse (guide.ts, tested).
 * The parent isn't looked up via listSplitParents: it goes through the search index, which may not see a body prep
 * just edited, and parents split for "not enough context" keep Sandcastle and would be excluded by withoutLabel.
 * Every step only warns on failure: a missed endorsement means the child gets needs-triage next pass and waits for a
 * human — an acceptable degradation.
 */
function endorseSplitChildren(parent: number) {
  // 没配 agentLogin 时子议题的作者就是宿主机身份，本来就可信，不打标签。
  // Without an agentLogin the children are authored by the host identity, trusted already; no labelling.
  if (project.agentLogin === undefined) return;
  const open = attempt(() => forge.listOpenIssues([]));
  if (!open.ok) {
    console.warn(t("  ⚠ 查 open 议题给拆出的子议题背书失败：", "  ⚠ Listing open tickets to endorse split children failed: ") + open.out.slice(0, 200));
    return;
  }
  const parentBody = open.value.find((i) => i.number === parent)?.body;
  // 父议题不在 open 列表里（已被关掉）就没有 Split into 可查，不打标签。/ The parent isn't in the open list (already closed): no Split into to read, nothing to endorse.
  if (parentBody === undefined) return;
  // 已带 trusted 的滤掉，不给同一个议题重复打；已关闭的议题不在 listOpenIssues 里，自然排除。
  // Already-trusted tickets are filtered out so none is labelled twice; closed ones aren't in listOpenIssues and drop out on their own.
  const candidates = open.value.filter((i) => !i.labels.includes(LABEL.trusted));
  for (const n of childrenToEndorse(parent, parentBody, candidates, project.agentLogin)) {
    attempt(() => forge.ensureLabel(LABEL.trusted, "0e8a16", M.trustedLabelDesc));
    const labelled = attempt(() => forge.addLabel(String(n), LABEL.trusted));
    if (labelled.ok) console.log(t(`  ✓ 给拆出的子议题 #${n} 打上 ${LABEL.trusted}（宿主机背书）`, `  ✓ Labelled split child #${n} ${LABEL.trusted} (host endorsement)`));
    else console.warn(t(`  ⚠ 给拆出的子议题 #${n} 打 ${LABEL.trusted} 失败：`, `  ⚠ Labelling split child #${n} ${LABEL.trusted} failed: `) + labelled.out.slice(0, 200));
  }
  // 列在 Split into 里却因 Parent 段不含父议题号被跳过的子议题逐个告警（#548）：孙议题的 Parent 段先写祖父议题号时
  // 背书曾静默漏掉，只能从下一轮的 needs-triage 空转倒查；只看 candidates（open、还没 trusted），已背书或
  // 已关闭的子议题不会每轮误报。/ Warn per child listed in Split into but skipped because its Parent section doesn't
  // mention the parent (#548): with a grandparent number first the endorsement used to be missed silently and only
  // surfaced as next pass's needs-triage spin. Only candidates (open, not yet trusted) — endorsed or closed children
  // won't be reported over and over.
  for (const n of childrenParentMismatch(parent, parentBody, candidates, project.agentLogin)) {
    console.warn(t(`  ⚠ 拆出的子议题 #${n} 列在 #${parent} 的 Split into 里，但 ## Parent 没指回 #${parent}，未背书`, `  ⚠ Split child #${n} is listed in #${parent}'s Split into but its ## Parent doesn't point back to #${parent}; not endorsed`));
  }
}

/**
 * 已关闭议题上的残留状态标签：prepped / pr-open / merging / reviewed / stuck / waiting-main 去掉（decided 等人事后确认、
 * flaky 是分类，不动）。逐个查六个标签、费限额，由 cleanupClosedIssues 按 sweepLabels 调用（#867，每 30 分钟一次）。
 * Stale status labels on closed tickets: prepped / pr-open / merging / reviewed / stuck / waiting-main are removed
 * (decided waits for human confirmation and flaky is a classification, both untouched). Querying six labels one by one
 * spends quota, so cleanupClosedIssues calls this under sweepLabels (#867, once per 30 minutes).
 */
function clearClosedIssueLabels() {
  // 循环本体在 closed-this-run.ts 的 clearClosedLabels（#1232，有测试）；这里只管终端输出，文案逐字不变。
  // The loop itself is closed-this-run.ts's clearClosedLabels (#1232, tested there); this function only prints, the
  // copy stays byte-identical.
  for (const { label, cleared, warns } of clearClosedLabels(forge, [LABEL.prepped, LABEL.prOpen, LABEL.merging, LABEL.reviewed, LABEL.stuck, LABEL.waitingMain])) {
    for (const w of warns) {
      if (w.id !== undefined) console.warn(t(`  ⚠ 去掉 #${w.id} 的 ${label} 失败：`, `  ⚠ Removing ${label} from #${w.id} failed: `) + w.out.slice(0, 200));
      else console.warn(t(`  ⚠ 查带 ${label} 的已关闭议题失败：`, `  ⚠ Listing closed tickets labelled ${label} failed: `) + w.out.slice(0, 200));
    }
    if (cleared.length > 0) console.log(t(`  🧹 已关闭的议题去掉 ${label}：${cleared.join("、")}`, `  🧹 Removed ${label} from closed tickets: ${cleared.join(", ")}`));
  }
}

/**
 * 已关闭议题的残留：人在 GitHub 上手动合并 Sandcastle 的 PR、或在运行中途合并 / 关掉正在做的议题时，
 * land 不会走到删分支那一步（2026-11-08 #450：PR #456 由人合并），远端分支、本地 worktree 与分支、
 * sandcastle:* 状态标签都留着。每次调度开头清一次：
 * - 已关闭议题上的 prepped / pr-open / stuck / waiting-main 去掉（decided 等人事后确认、flaky 是分类，不动）——
 *   这一段查六个标签、费限额，节流成每 30 分钟一次（#867，schedule() 按 sweepDue 传 sweepLabels）；
 * - 已关闭议题的遗留交付记录（phase 不是 ended、不在 running 表）标成 ended / abandoned（#1136 决定 1、3）——
 *   与标签清扫放在同一节流下（decided 评论选项 A），每条候选记录多一次 issueState 查询（每轮缓存），不另起
 *   全量 API 调用；
 * - `sandcastle/issue-<n>` 只在议题已关闭、且这个分支有已合并的 PR 时删：远端分支、本地 worktree、本地分支。
 *   worktree 有未提交改动时 git 拒绝删除，留着并警告。没合并就关掉的议题（不做了）分支留着，里面的提交可能还有人要看。
 *   这一段只用 git、issueState、findPr，不节流，每轮照跑。
 * 出错只打警告。
 * Closed-ticket leftovers: when a human merges Sandcastle's PR by hand on GitHub, or merges / closes an in-flight ticket
 * mid-run, land never reaches the branch-deletion step (2026-11-08 #450: PR #456 was merged by a human), so the remote
 * branch, the local worktree and branch, and the sandcastle:* status labels all stay behind. Cleaned once at the start of
 * every scheduling pass:
 * - prepped / pr-open / stuck / waiting-main are removed from closed tickets (decided awaits after-the-fact human
 *   confirmation and flaky is a classification, both untouched) — this part queries six labels and spends quota,
 *   throttled to once per 30 minutes (#867; schedule() passes sweepLabels per sweepDue);
 * - leftover delivery records of closed tickets (phase not ended, not in the running table) are marked
 *   ended / abandoned (#1136's decisions 1 and 3) — throttled with the label sweep (decided comment, option A), one
 *   cached issueState lookup per candidate record, no extra whole-repo API call;
 * - `sandcastle/issue-<n>` is deleted only when the ticket is closed and the branch has a merged PR: the remote branch,
 *   the local worktree, the local branch. With uncommitted changes in the worktree git refuses the deletion — it stays
 *   with a warning. Branches of tickets closed without merging (work dropped) stay; their commits may still matter to
 *   someone. This part only uses git, issueState and findPr, isn't throttled, and runs every pass.
 * Errors only warn.
 */
async function cleanupClosedIssues(sweepLabels: boolean) {
  // sweepLabels 为 false 时跳过标签查询，下面的分支 / worktree 清理照跑（#867）。
  // With sweepLabels false the label queries are skipped while the branch / worktree cleanup below still runs (#867).
  if (sweepLabels) {
    clearClosedIssueLabels();
    // 已关闭议题的遗留交付记录收尾（#1136 决定 1、3）：与标签清扫同一节流（decided 评论选项 A），不在 running
    // 表里的才动，本进程正在跑的交付不受影响。
    // Leftover delivery records of closed tickets (#1136's decisions 1 and 3): throttled with the label sweep
    // (decided comment, option A), only records outside the running table are touched — this process's own
    // deliveries are unaffected.
    for (const n of abandonClosedDeliveries(process.cwd(), new Set(running.keys()), (issue) => issueState(Number(issue)) === "closed")) {
      console.log(t(`🧹 已关闭的议题 #${n} 的交付记录标为结束（遗留）`, `🧹 Closed issue #${n}: delivery record marked ended (leftover)`));
    }
  }

  const branchOf = /^sandcastle\/issue-(\d+)$/;
  const remote = await gitRemote(["ls-remote", "--heads", REMOTE, "sandcastle/issue-*"]);
  if (!remote.ok) console.warn(t("  ⚠ 列远端的 sandcastle 分支失败：", "  ⚠ Listing remote sandcastle branches failed: ") + remote.out.slice(0, 200));
  const remoteBranches = remote.ok
    ? remote.out.split("\n").map((line) => line.split("\t")[1]?.replace(/^refs\/heads\//, "") ?? "").filter((b) => branchOf.test(b))
    : [];
  const local = trySh("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/sandcastle/"]);
  const localBranches = local.ok ? local.out.split("\n").filter((b) => branchOf.test(b)) : [];
  // git worktree list --porcelain：每个 worktree 一段，`worktree <path>` 后面跟 `branch refs/heads/<name>`
  const worktrees = new Map<string, string>();
  let path = "";
  for (const line of trySh("git", ["worktree", "list", "--porcelain"]).out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/")) worktrees.set(line.slice("branch refs/heads/".length), path);
  }

  for (const branch of new Set([...remoteBranches, ...localBranches])) {
    const id = branch.match(branchOf)![1]!;
    if (!issueClosed(id)) continue;
    // 清理这一步认定议题已关了，同一轮的 plan 却还可能列它（forge 列表 / 搜索索引滞后，#519）：记进集合后
    // listIssues 就不再返回它，打断「同一轮先清理、又开工」的循环。issueClosed 查询出错按「没关」走 continue，
    // 不会误记。
    // This pass's cleanup has confirmed the ticket closed, yet the same pass's plan may still list it (the forge's
    // listing / search index lags, #519): noting it makes listIssues drop it, breaking the "cleanup first, then start
    // it again in the same pass" loop. An issueClosed lookup error counts as "not closed" and continues, so it is never
    // noted by mistake.
    closedThisRun.note(id);
    const pr = attempt(() => forge.findPr(branch, "merged"));
    if (!pr.ok || !pr.value) continue;
    const removed: string[] = [];
    if (remoteBranches.includes(branch)) {
      const deleted = await gitRemote(["push", REMOTE, "--delete", branch]);
      if (deleted.ok) removed.push(t("远端分支", "remote branch"));
      else console.warn(t(`  ⚠ 删除远端分支 ${branch} 失败：`, `  ⚠ Deleting remote branch ${branch} failed: `) + deleted.out.slice(0, 200));
    }
    const worktree = worktrees.get(branch);
    if (worktree) {
      const gone = trySh("git", ["worktree", "remove", worktree]);
      if (!gone.ok) {
        console.warn(t(`  ⚠ #${id} 的 worktree ${worktree} 没删（有未提交改动？）：`, `  ⚠ Didn't remove #${id}'s worktree ${worktree} (uncommitted changes?): `) + gone.out.slice(0, 200));
        continue;
      }
      removed.push("worktree");
    }
    if (localBranches.includes(branch) && trySh("git", ["branch", "-D", branch]).ok) removed.push(t("本地分支", "local branch"));
    if (removed.length > 0)
      console.log(t(`  🧹 #${id} 已关闭、PR #${pr.value} 已合并，删除${removed.join("、")}`, `  🧹 #${id} closed and PR #${pr.value} merged; deleted ${removed.join(", ")}`));
  }
}

/**
 * 这个议题的本地状态是不是「当前交付已被 cancel 命令取消」（S10c，#280）：plan 用它跳过，直到 retry / resume（#213
 * 的后续子议题）把状态换掉。判定在 src/delivery-state.ts 的 cancelledLocal：phaseResult 为 cancelled 就算，phase
 * 不再看——#1159 起启动收尾会把遗留记录标成 ended / interrupted，之后恢复合并途中被取消时取消路径只改
 * phaseResult，记录落在 {ended, cancelled}，一样要跳过。本地状态读不回按没取消——本地状态可丢，丢了只会导向多跑、
 * 不会导向放行合并（ADR 0009）。
 * Whether this ticket's local state says "its current delivery was cancelled by the cancel command" (S10c, #280):
 * plan skips on it until retry / resume (a follow-up of #213) replaces the state. The judgment lives in
 * cancelledLocal (src/delivery-state.ts): phaseResult cancelled counts, regardless of phase — since #1159 the startup
 * close-out marks leftover records ended / interrupted, and a cancel during the resumed merge only rewrites
 * phaseResult, leaving the record {ended, cancelled}, which must still be skipped. An unreadable local state counts as
 * not cancelled — local state is disposable, and losing it can only lead to an extra run, never to a merged gate
 * bypass (ADR 0009).
 */
function cancelledLocally(n: number): boolean {
  return cancelledLocal(readDeliveryState(process.cwd(), String(n)));
}

/**
 * 能在 main 上开工、且可以并行的议题，按编号从小到大。
 * blocker 没关（包括已开 PR 未合并）的跳过；和已选的议题、或等人审（pr-open）的议题改同一个文件的跳过，
 * 所以冲突时总是编号小的先做，等人审的 PR 合入或关闭前不会有第二个 PR 改同一个文件。
 * 被 blocker 挡住的议题不占文件，不会连带挡住编号大的议题。
 * running 是正在 build / 落地的议题：不再选，它们改的文件和等人审的议题一样先占上；最多补满 slots 个。
 * Tickets that can start on main and run in parallel, in ascending number order.
 * Skip tickets with open blockers (including PRs opened but not merged), and tickets changing a file also changed by a picked ticket or one under review (pr-open),
 * so on a clash the lower number always goes first, and no second PR touches the same file until the one under review is merged or closed.
 * Tickets held by blockers don't claim files, so they don't also hold back higher-numbered tickets.
 * running holds tickets being built / landed: they aren't picked again, and their files are claimed like those of tickets under review; fill up to slots tickets.
 */
function plan(running: ReadonlySet<string>, slots: number, quiet = false): Issue[] {
  const log = quiet ? () => {} : console.log;
  const warn = quiet ? () => {} : console.warn;
  // 队列快照只在非 quiet 的调度调用里记（#687）：quiet 探测（prep 探剩余空位）一轮会跑多次、不代表一次调度，
  // 记了会覆盖正式调度留下的快照，和 lastQueued 的口径一致。
  // The queue snapshot records only in non-quiet scheduling calls (#687): the quiet probe (prep sensing remaining
  // slots) runs several times a pass and stands for no scheduling, and recording would overwrite the snapshot the
  // real scheduling pass left — the same reading as lastQueued.
  const rec = quiet ? undefined : queueRecorder();
  // 只列一次 picked 的议题、在本地按标签分成 candidates / waiting（#524）：按标签的列表接口有延迟，两次列议题
  // 会看到同一个议题的不同标签状态，「等人审的它」把「候选的它」挡住。同一份列表分组后两边视图一致。
  // 顺手把还带 stuck / pr-open 标签的议题号记进 stuckSeen / prOpenSeen（#1011、#1015，催办扫描的 stillOpen 用）——同一份列表、零额外 forge 调用。
  // List the picked tickets once and split them locally into candidates / waiting (#524): the label-based listing
  // lags, and two listings could see the same ticket with different labels, making "itself under review" block
  // "itself as a candidate". Grouping one listing keeps both sides consistent.
  // The numbers still carrying stuck / pr-open are recorded into stuckSeen / prOpenSeen along the way (#1011, #1015,
  // the reminder scan's stillOpen) — the same listing, zero extra forge calls.
  const pickedListed = listIssues([LABEL.picked]);
  stuckSeen = new Set(pickedListed.filter((i) => i.labels.includes(LABEL.stuck)).map((i) => String(i.number)));
  prOpenSeen = new Set(pickedListed.filter((i) => i.labels.includes(LABEL.prOpen)).map((i) => String(i.number)));
  const { candidates, waiting } = splitPicked(pickedListed, LABEL);
  // 等人审的 PR 还没合进 main：它们改的文件先占上，免得新议题在旧 main 上改同一个文件，两个 PR 互相冲突。
  // PRs under review aren't in main yet: claim their files first, so a new ticket doesn't change the same file on an old main and make the two PRs conflict.
  const taken = new Map<string, number>();
  const awaitingReview = new Set<number>();
  for (const w of waiting.sort((a, b) => a.number - b.number)) {
    awaitingReview.add(w.number);
    for (const f of changedFiles(w.body, APPEND_ONLY).files) if (!taken.has(f)) taken.set(f, w.number);
  }
  // 带 merging 的议题（上次运行在等检查 / 合并时被中断，由 resumeMerging 接着做）和正在做的议题一样占着文件、不重新开工。
  // Tickets labelled merging (interrupted last run while waiting for checks / merging; resumeMerging picks them up) claim files like running ones and aren't started again.
  const merging = (c: ListedIssue) => c.labels.includes(LABEL.merging);
  for (const r of candidates.filter((c) => running.has(String(c.number)) || merging(c))) {
    rec?.running(String(r.number), r.title); // 占着空位的议题进快照（#687，#1110 起带标题） / tickets holding a slot go into the snapshot (#687, titled since #1110)
    for (const f of changedFiles(r.body, APPEND_ONLY).files) if (!taken.has(f)) taken.set(f, r.number);
  }
  // 依赖只认同一目标分支或 baseBranch 上的合并（#601、ADR 0016）：目标不是 base 的议题，被依赖议题的合并提交
  // 不是 <remote>/<目标> 也不是 <remote>/<base> 的祖先时，它的改动在本议题的分支上看不到，不开工。到这里
  // 依赖都已关闭（judgeQueue 的逐个议题判定先按缺失 / 未关过滤过），问的只是「合在了哪条分支」。目标是 base 的
  // 议题完全不进这里：不调 forge、不跑 git，老场景零变化。
  // A dependency counts only when merged onto the same target branch or the baseBranch (#601, ADR 0016): when this
  // ticket targets something other than base and the dependency's merge commit is an ancestor of neither
  // <remote>/<target> nor <remote>/<base>, its changes aren't visible on this ticket's branch and it doesn't start.
  // Every dependency is closed by now (missing / open ones were filtered first in judgeQueue's per-ticket judgment);
  // the only question is "which branch did it merge into". Tickets targeting base never reach here: no forge calls,
  // no git, byte-for-byte the old behaviour.
  const dependencyReason = (c: ListedIssue, target: string): QueueReason | undefined => {
    if (target === BASE_BRANCH) return undefined;
    // 判断前每个目标分支一轮只 fetch 一次（plan 一轮跑两次）：本轮只保证 fetch 过 base。plan 是同步函数，
    // 不能 await gitRemote，用 trySh；fetch 失败（目标分支还没在远端建出来）不算错，照常判断——
    // isAncestor 对不存在的 ref 按不是祖先处理，只剩 base 那一支能放行。
    // Each target branch is fetched once per pass before judging (plan runs twice a pass): only base is guaranteed
    // fetched this pass. plan is synchronous and can't await gitRemote, so trySh; a failed fetch (the target branch
    // doesn't exist remotely yet) isn't an error and judging proceeds — isAncestor reads a missing ref as "not an
    // ancestor", leaving only the base side able to pass.
    if (!fetchedTargets.has(target)) {
      trySh("git", ["fetch", REMOTE, target]);
      fetchedTargets.add(target);
    }
    const isAncestor = gitIsAncestor();
    for (const n of blockersOf(c.body)) {
      const found = blockerPr(n);
      if (!found.ok) {
        // fail-closed：查不到就当不满足、这一轮跳过本议题，只打日志不打 stuck（出错不缓存，下轮重试）。
        // Fail-closed: an unreadable dependency counts as unsatisfied and skips this ticket this pass — log only,
        // no stuck label (errors aren't cached; retried next pass).
        return { kind: "dependencyBranch", blocker: `#${n}`, target }; // 查询失败不带 mergedOn（#687） / the failed lookup omits mergedOn (#687)
      }
      const landed = blockerLanded(found.pr, target, BASE_BRANCH, isAncestor, REMOTE);
      if (!landed.ok) return { kind: "dependencyBranch", blocker: `#${n}`, mergedOn: landed.mergedOn, target };
    }
    return undefined;
  };
  // 「候选议题 → scheduled / skipped + reason」的逐个议题判定（#912）：搬进 queue-snapshot.ts 的 judgeQueue 纯函数，
  // 依赖全部经参数注入（forge 查询惰性、有顺序：closed 只查要开工的议题、依赖只在目标不是 base 时查——
  // dependencyReason 里兜着，预取会改变 forge 调用次数、还会提前触发 untrusted 的打标签副作用）；plan 只按
  // 判定结果打原有日志、执行副作用（stuckOnMissing / waitingOn / markStuck）并喂给 queueRecorder。fallback /
  // 没认出文件的两条 ⚠ 不是跳过、不进快照，由 files 回调在判定途中打。被 allowed（only 范围）排除的议题不进
  // 快照，照旧在这里先滤掉。
  // The per-ticket "candidate → scheduled / skipped + reason" judgment (#912) moved into judgeQueue, a pure function
  // in queue-snapshot.ts with every dependency injected (forge lookups are lazy and ordered: closed is confirmed only
  // for tickets about to start, dependencies only when the target isn't base — wrapped in dependencyReason;
  // prefetching would change the forge call count and fire untrusted's labelling side effects early); plan logs the
  // original texts per verdict, runs the side effects (stuckOnMissing / waitingOn / markStuck) and feeds a
  // queueRecorder. The fallback / no-files ⚠ warns are not skips and stay out of the snapshot; the files callback
  // prints them mid-judgment. Tickets excluded by allowed (the only scope) stay out of the snapshot and are still
  // filtered here first.
  const verdicts = judgeQueue(
    candidates.filter((c) => allowed(c.number) && !running.has(String(c.number)) && !merging(c)),
    slots,
    {
      sort: byUrgency,
      isCancelled: (c) => cancelledLocally(c.number),
      untrusted: (c, q) => holdUntrusted(c, q),
      missingBlockers: (c) => missingBlockers(c.body),
      openBlockers: (c) => openBlockers(c.body),
      files: (c) => {
        const { files, fallback } = changedFiles(c.body, APPEND_ONLY);
        if (fallback)
          warn(
            t(
              `  ⚠ #${c.number} 的指引里没认出 Change 行，按指引引用的文件处理：${files.join("、")}`,
              `  ⚠ No Change lines recognized in #${c.number}'s guide; using the files it references: ${files.join(", ")}`,
            ),
          );
        else if (files.length === 0)
          warn(t(`  ⚠ #${c.number} 的指引里没认出要改的文件，按不改已有文件处理`, `  ⚠ No files to change recognized in #${c.number}'s guide; assuming it changes no existing files`));
        return files;
      },
      issueState: (c) => issueState(c.number),
      resolveTarget: (c) => resolveTargetBranch(c, project.branches ?? [], BASE_BRANCH),
      dependencyCheck: dependencyReason,
    },
    { taken, awaitingReview, running, quiet },
  );
  // 按判定结果打原有日志、执行副作用、喂记录器：文案一字不改（中英两份）。
  // Log, run the side effects and feed the recorder per verdict: the texts are byte-for-byte unchanged (both languages).
  const picked: Issue[] = [];
  for (const v of verdicts) {
    const n = String(v.issue.number);
    if (v.state === "scheduled") {
      rec?.schedule(n, v.issue.title); // 开工的议题进快照（#687，#1110 起带标题） / the ticket about to start goes into the snapshot (#687, titled since #1110)
      // 已有外部 PR（`Closes` 了这个议题）时在它的分支上接着改；否则照旧用自己的分支。
      // When an external PR (that `Closes` this ticket) exists, continue on its branch; otherwise use our own branch as usual.
      const pr = prFor(n);
      const branch = pr && !pr.branch.startsWith("sandcastle/") ? pr.branch : ownBranch(n);
      picked.push({
        id: n, title: v.issue.title, branch, target: resolveTargetBranch(v.issue, project.branches ?? [], BASE_BRANCH), browserCheck: ticketHasBrowserCheck(v.issue.body), reviewed: v.issue.labels.includes(LABEL.reviewed),
        estimate: ticketEstimate(v.issue.body, APPEND_ONLY),
        ...protectedGrant(v.issue),
      });
      continue;
    }
    const reason = v.reason;
    rec?.skip(n, reason, v.issue.title); // 没开工的议题进快照，标题一并带上（#1110） / the skipped ticket goes into the snapshot with its title (#1110)
    switch (reason.kind) {
      case "untrusted":
        // 原因由 holdUntrusted 自己打：安静模式经 skipLog 去重打一行，非安静模式打的是带作者、打标签动作的那行（#1393）。
        // holdUntrusted prints the reason itself: a deduped skipLog line in quiet mode, the line naming the author and the labelling otherwise (#1393).
        break;
      case "cancelledLocally":
        // 本地交付记录是已取消（#1393）：以前不出声，现在经去重打一行。
        // The local delivery record says cancelled (#1393): silent before, now one deduped line.
        skipLog(v.issue.number, M.skipCancelled(v.issue.number));
        break;
      case "noSlot":
        break; // 满员是正常状态，不打 / a full board is normal, never logged
      case "missingBlockers": {
        // reason 里的 #n 是 missingBlockers 判定的结果，拆回编号给 stuckOnMissing；不重跑判定——它会再查一轮 forge。
        // The #n strings in reason are missingBlockers' verdict; split them back into numbers for stuckOnMissing
        // instead of re-judging — that would query the forge all over again.
        if (!quiet) stuckOnMissing(v.issue, reason.issues.map((s) => Number(s.slice(1)))); // quiet 时只跳过，不打 stuck / when quiet, only skip, don't label stuck
        break;
      }
      case "blockers": {
        waitingOn.set(v.issue.number, reason.issues.map((s) => Number(s.slice(1))));
        log(t(`  跳过 #${n}：blocker ${reason.issues.join("、")} 还没关`, `  Skipping #${n}: blocker ${reason.issues.join(", ")} still open`));
        break;
      }
      case "fileConflict": {
        // ownerKind 和下面 why 的三种文案一一对应：等人审的、正在做的、本轮刚 picked 的（#687）。
        // ownerKind maps one-to-one onto why's three texts below: awaiting review, in progress, picked this pass (#687).
        const owner = Number(reason.owner);
        let why: string;
        if (awaitingReview.has(owner)) why = t(`等人审的 #${owner}（PR 合入或关闭后再做）`, `#${owner}, which is waiting for review (will run after that PR is merged or closed)`);
        else if (running.has(String(owner))) why = t(`正在做的 #${owner}`, `#${owner}, which is in progress`);
        else why = `#${owner}`;
        log(t(`  跳过 #${n}：和${why} 都改 ${reason.file}`, `  Skipping #${n}: it and ${why} both change ${reason.file}`));
        break;
      }
      case "closed":
        log(t(`  跳过 #${n}：议题其实已关闭（列表滞后）`, `  Skipping #${n}: it is already closed (stale listing)`));
        break;
      case "targetBranch": {
        // 目标分支解析抛错（多个 branch: 标签、名字不合法）只影响这个议题：打 stuck 交给人，不让整轮调度挂掉。
        // quiet 时不打，同上面缺 blocker 的处理。 / A throwing target-branch resolution (several branch: labels, an
        // illegal name) affects only this ticket: mark it stuck for a human instead of taking down the whole scheduling
        // pass. Not marked when quiet, like the missing-blocker case above.
        if (!quiet) {
          log(t(`  ⚠ #${n} 解析目标分支失败`, `  ⚠ #${n}: resolving the target branch failed`));
          const error = v.error ?? "";
          const r = attempt(() => markStuck(n, error, { phase: "schedule", class: "policy" }));
          if (!r.ok) console.warn(t(`  ⚠ #${n} 打 ${LABEL.stuck} 失败：`, `  ⚠ Labelling #${n} ${LABEL.stuck} failed: `) + r.out.slice(0, 200));
        }
        break;
      }
      case "dependencyBranch": {
        const { blocker, target } = reason;
        if (reason.mergedOn === undefined) {
          log(t(`  跳过 #${n}：查依赖 ${blocker} 的合并去向失败，这一轮不动`, `  Skipping #${n}: couldn't tell where dependency ${blocker} merged; leaving it this pass`));
          break;
        }
        // mergedOn 收进 const：属性收窄带不进闭包。 / mergedOn goes into a const: property narrowing doesn't carry into closures.
        const mergedOn = reason.mergedOn;
        log(t(
          `  跳过 #${n}：依赖 ${blocker} 合在 \`${mergedOn}\`，本议题目标是 \`${target}\``,
          `  Skipping #${n}: dependency ${blocker} merged into \`${mergedOn}\` while this ticket targets \`${target}\``,
        ));
        if (!quiet) {
          const r = attempt(() => markStuck(n, M.blockerOnOtherBranch(blocker, mergedOn, target, LABEL.stuck), { phase: "schedule", class: "policy" }));
          if (!r.ok) console.warn(t(`  ⚠ #${n} 打 ${LABEL.stuck} 失败：`, `  ⚠ Labelling #${n} ${LABEL.stuck} failed: `) + r.out.slice(0, 200));
        }
        break;
      }
    }
  }
  // 队列快照（#395）：非 quiet 的调度调用把没在跑、没开工的候选议题号留给指标文件；prep 里那次 quiet 调用只探
  // 剩余空位、不代表一次调度，不更新它。
  // The queue snapshot (#395): the non-quiet scheduling call leaves the candidates neither running nor started for the
  // metrics files; the quiet call inside prep only probes the remaining slots, stands for no scheduling pass, and doesn't update it.
  if (!quiet) {
    const started = new Set(picked.map((p) => p.id));
    lastQueued = candidates.filter((c) => !running.has(String(c.number)) && !started.has(String(c.number))).map((c) => String(c.number));
    // 快照收进模块级变量、不在 plan 里写文件（#687）：plan 抛错时主循环会整轮退避重跑，写了一半的快照不该落地。
    // The snapshot collects into the module-level variable and plan itself writes no file (#687): a throwing plan makes
    // the main loop back off and rerun the whole pass, and a half-written snapshot must not land.
    lastQueueSnapshot = rec?.done(new Date());
  }
  return picked;
}

/** implement 的几次会话合在一起（每次会话单独挑档案，分开跑）。 / implement's sessions combined (each session picks its own profile and runs separately). */
type Sessions = { iterations: sandcastle.IterationResult[]; stdout: string; completionSignal?: string };
const peakContext = (...runs: ({ readonly iterations: readonly sandcastle.IterationResult[] } | undefined)[]) =>
  Math.max(
    0,
    // 每次会话取会话文件里单条消息的最大上下文；只看结束时的大小会漏掉中途压缩前的峰值。
    // Each session takes the largest single-message context in its session file; looking only at the final size misses the peak before a mid-session compaction.
    ...runs.flatMap((run) => (run?.iterations ?? []).map(sessionPeak)),
  );

/**
 * 议题能放行的受保护路径：指引里的 `- **Protected**` 项，且议题带 allow-protected 标签、标签是有写权限的人（不是 agent）打的（验收 H2）。
 * 查标签是谁打的出错，或 forge 查不了，都按没确认处理（fail-closed）；没确认的项放进 protectedPending，留 PR 时提示。
 * The protected paths a ticket may change: the guide's `- **Protected**` entries, provided the ticket carries the allow-protected label applied by
 * someone with write access (not the agent) (acceptance H2). An error looking up who applied it, or a forge that can't tell, counts as unconfirmed
 * (fail-closed); unconfirmed entries go into protectedPending for the leave-for-human hint.
 */
const protectedGrant = (issue: { number: number; body: string; labels: readonly string[] }): { allowProtected: string[]; protectedPending: string[] } => {
  const actorOk = () => {
    if (forge.labelActor === undefined) return false;
    const r = attempt(() =>
      labelActorOk(forge.labelActor!(String(issue.number), LABEL.allowProtected), {
        agentLogin: project.agentLogin,
        viewerLogin: () => forge.viewerLogin(),
        permission: (l) => forge.repoPermission(l),
      }),
    );
    return r.ok && r.value;
  };
  const { allowed, pending } = grantedProtected(issue.body, issue.labels.includes(LABEL.allowProtected), actorOk);
  return { allowProtected: allowed, protectedPending: pending };
};

/**
 * browserCheck：议题正文有没有 `- **Browser check**`（plan 时设；resume 构造的不带，那条路不走 land）。
 * reviewed：议题带 sandcastle:reviewed（#49，plan 时设）；build 打 / 去这个标签时同步改它，retryTransient 重跑 build 时看得到。
 * estimate：议题的预估大小（#781 的 ticketEstimate，plan 时从正文算），implement 的用量记录带上它做拆议题校准（#768）；resume 构造的不带，那路的 implement 记录不写这个字段。
 * browserCheck: whether the ticket body has `- **Browser check**` (set by plan; the ones built on resume lack it, and that path doesn't go through land).
 * reviewed: the ticket is labelled sandcastle:reviewed (#49, set by plan); build updates it when adding / removing the label so a retryTransient rerun of build sees it.
 * estimate: the ticket's size estimate (#781's ticketEstimate, computed from the body by plan), carried on implement's usage records for split calibration (#768); resume-built ones lack it, so their implement records carry no such field.
 * allowProtected：议题实现指引里 `- **Protected**` 允许改、且有人用 allow-protected 标签确认过的受保护路径（protected-paths.ts 的 grantedProtected，#76、验收 H2）；plan 和恢复路径从议题正文取，缺省（如外部 PR）按 [] 处理，命中全挡。
 * allowProtected: protected paths the ticket's implementation guide allows via `- **Protected**` and a human confirmed with the allow-protected label (grantedProtected in protected-paths.ts, #76, acceptance H2); plan and the resume path read it from the ticket body, and when absent (e.g. external PRs) it's treated as [], so every hit blocks.
 * protectedPending：指引列了、但没人用 allow-protected 标签确认的放行项（验收 H2），只用来在留 PR 时提示。
 * protectedPending: entries the guide lists but nobody confirmed with the allow-protected label (acceptance H2), used only for the leave-for-human hint.
 * afterMainFix：议题带 sandcastle:waiting-main（#86），是 main-broken 修好后的恢复：强制 rebase、重跑门槛后合并，waiting-main 留到结果出来再去（#119）。
 * afterMainFix: the ticket carries sandcastle:waiting-main (#86), a resume after main-broken was fixed: a forced rebase reruns the gate before merging, and waiting-main comes off only once the outcome is in (#119).
 * target：议题要合进的目标分支（#592、ADR 0016；plan 和恢复 merging 的循环用 resolveTargetBranch 解析，解析抛错的议题
 * 打 stuck 不开工）。等于 baseBranch 时一切照旧；工作分支从它切、PR 的 base、rebase / 冲突 / 「没有改动」判断都对它做。
 * target: the branch this ticket merges into (#592, ADR 0016; plan and the merging-resume loop resolve it with
 * resolveTargetBranch — a throwing resolution marks the ticket stuck instead of starting it). Equal to baseBranch keeps
 * today's behaviour; the work branch is cut from it, and the PR base, the rebase / conflict / "no changes" judgements
 * all face it.
 */
type Issue = { id: string; title: string; branch: string; target: string; browserCheck?: boolean; reviewed?: boolean; estimate?: TicketEstimate; allowProtected?: string[]; protectedPending?: string[]; afterMainFix?: boolean };

const ownBranch = (issueId: string | number) => `sandcastle/issue-${issueId}`;

/** 议题目标分支的远端跟踪 ref（`<remote>/<target>`，#592）：工作分支从它切、门槛前 rebase 也对它做。 / The target branch's remote-tracking ref (`<remote>/<target>`, #592): the work branch is cut from it and the pre-gate rebase faces it. */
const targetRef = (issue: Issue) => `${REMOTE}/${issue.target}`;
/**
 * 外部 PR：别人（其他 agent、人）开的、`Closes` 了这个议题的 PR，分支不是 `sandcastle/` 开头。
 * Sandcastle 在它的分支上接着改，但只做普通 push：不 force、不 rebase、不合并、不删分支，合并留给人。
 * External PR: a PR opened by someone else (another agent, a person) that `Closes` this ticket, with a branch not starting with `sandcastle/`.
 * Sandcastle continues on its branch but only with plain pushes: no force, no rebase, no merge, no branch deletion; merging is left to a human.
 */
const isExternal = (issue: Issue) => !issue.branch.startsWith("sandcastle/");

/**
 * 工作分支相对目标基线已有的提交行（`git log --format="- %h %s"`，一行 `- <短哈希> <标题>`）：reprep 评论列给
 * prep 看、会话上限的 stuck 通知列给人看（stuck-action.ts）。读不到（基线 ref 缺失、git 出错）时返回空数组，
 * 调用方按「还没有提交」处理（fail-closed，不猜）。
 * The commit lines the work branch already has over its target base (`git log --format="- %h %s"`, one
 * `- <short hash> <subject>` per line): the reprep comment lists them for prep and the session-limit stuck
 * notification lists them for the human (stuck-action.ts). Unreadable (missing base ref, git error) returns an
 * empty array, which callers treat as "no commits yet" (fail-closed, no guessing).
 */
const branchCommits = (issue: Issue): string[] => {
  const log = trySh("git", ["log", "--format=- %h %s", `${targetRef(issue)}..${issue.branch}`]);
  return log.ok && log.out ? log.out.split("\n").filter((line) => line.trim() !== "") : [];
};

/**
 * 会话上限的 stuck（再 prep 后仍没做完、外部 PR 超限）通知的「需要你做」段：分支链接 + 已有提交 + 通用重来
 * 办法（#670）。链接从议题链接推导：Forge 接口没有 branchUrl，`src/forges/*` 在受保护路径里不能加方法。
 * The "what you need to do" section for a session-limit stuck (still unfinished after a re-prep, or over the limit
 * on an external PR): the branch link, the commits already there, and the generic rerun note (#670). The link is
 * derived from the ticket link: the Forge interface has no branchUrl, and src/forges/* is on the protected paths.
 */
const sessionStuckAction = (issue: Issue): string =>
  stuckAction(
    { kind: "session", stuckLabel: LABEL.stuck, branch: issue.branch, commits: branchCommits(issue), branchUrl: branchUrlFromIssueUrl(forge.issueUrl?.(issue.id), issue.branch) },
    M,
  );

/**
 * 推分支：自己的分支照旧 force-with-lease（rebase 过；远端分支被删时见 pushWithLease）；外部分支只做普通 push，被拒就报错。
 * Push the branch: our own branches use force-with-lease as before (they were rebased; for a deleted remote branch see pushWithLease); external branches get plain pushes and error when rejected.
 */
function pushBranch(issue: Issue) {
  return isExternal(issue)
    ? gitRemote(["push", REMOTE, `${issue.branch}:${issue.branch}`])
    : pushWithLease(REMOTE, issue.branch, ["-u"]);
}

/**
 * 这个议题的 open PR：先按 issue 关联（PR 正文的关闭写法），同时有自己的分支时用自己的；
 * 关联里只有一个本仓库的外部 PR 时用它；有多个外部 PR 时不猜，返回 null 并打日志。
 * 关联查不到（接口出错、没有关联）时退回按分支名 `sandcastle/issue-n` 查。
 * fork 来的 PR 一律排除：接手的分支都在本仓库，推分支的人必然有写权限，所以外部 PR 不用另查作者（#80）。
 * This ticket's open PR: first by issue link (the closing keyword in the PR body), preferring our own branch when both exist;
 * if the links contain exactly one external PR from this repo, use it; with several external PRs, don't guess: return null and log.
 * If the link lookup fails (API error, no links), fall back to the branch name `sandcastle/issue-n`.
 * PRs from forks are always excluded: every branch taken over lives in this repo, and whoever pushed it has write access, so external PRs need no author check (#80).
 */
function prFor(issueId: string | number): ForgePr | null {
  const view = (ref: string): ForgePr | null => {
    const pr = forge.viewPr(ref);
    return pr?.open ? pr : null;
  };
  const linked = attempt(() => forge.linkedPrIds(String(issueId)));
  const prs = linked.ok
    ? linked.value.map(view).filter((pr): pr is ForgePr => pr !== null && !pr.fromFork)
    : [];
  const own = prs.find((pr) => pr.branch === ownBranch(issueId));
  if (own) return own;
  const external = prs.filter((pr) => !pr.branch.startsWith("sandcastle/"));
  if (external.length > 1) {
    const prs = external.map((pr) => `#${pr.id}`);
    console.warn(
      t(`  ⚠ #${issueId} 关联了多个外部 PR（${prs.join("、")}），不知道在哪个上改，跳过`, `  ⚠ #${issueId} is linked to several external PRs (${prs.join(", ")}); can't tell which one to work on, skipping`),
    );
    return null;
  }
  return external[0] ?? view(ownBranch(issueId));
}

/**
 * 被依赖议题（已关闭）的改动落到哪了：先查自己分支上已合并的 PR（#600 的 mergeCommit 就从这里来），没有再从
 * issue 关联的 PR 里找第一个已合并、带合并提交的（照 prFor 的过滤，fork 不算）；都没有时 null（手动关闭、没有
 * 代码——按老行为算落地）。结果按议题号缓存进 blockerPrCache（plan 一轮跑两次）。forge 出错返回 { ok: false }，
 * 由调用方把这个议题当作不满足、这一轮跳过（fail-closed，下轮重试），出错不写缓存。viewPr 返回 null 也算 forge
 * 出错（它按约定出错不抛、只返回 null）：自己分支有号却读成 null 时不再去查关联 PR，关联 PR 里有一个读成 null
 * 也整体算出错——判断在 pickBlockerPr。
 * Where a (closed) dependency's changes landed: first the PR merged from its own branch (where #600's mergeCommit
 * comes from), then the first merged PR with a merge commit among the issue's linked PRs (filtered like prFor, no
 * forks); null when neither exists (closed by hand, no code — counts as landed, the old behaviour). Results are
 * cached per ticket in blockerPrCache (plan runs twice a pass). A forge error returns { ok: false } for the caller
 * to treat this ticket as unsatisfied and skip it this pass (fail-closed, retried next pass); errors are never cached.
 * viewPr returning null also counts as a forge error (by contract it returns null instead of throwing): a number on
 * its own branch that reads as null doesn't fall through to the linked PRs, and a single linked PR reading as null
 * makes the whole lookup an error — pickBlockerPr decides.
 */
function blockerPr(n: number): { ok: true; pr: ForgePr | null } | { ok: false } {
  if (blockerPrCache.has(n)) return { ok: true, pr: blockerPrCache.get(n) ?? null };
  const own = attempt(() => forge.findPr(ownBranch(n), "merged"));
  if (!own.ok) return { ok: false };
  // viewPr 出错按约定返回 null，不抛（forge.ts），null 的判定交给 pickBlockerPr；findPr / linkedPrIds 会抛，都在 attempt 里。
  // viewPr returns null on error by contract and doesn't throw (forge.ts), so pickBlockerPr judges the nulls; findPr / linkedPrIds do throw and sit in attempt.
  const ownPr = own.value === undefined ? null : forge.viewPr(own.value);
  let linked: (ForgePr | null)[] = [];
  if (own.value === undefined) {
    const ids = attempt(() => forge.linkedPrIds(String(n)));
    if (!ids.ok) return { ok: false };
    linked = ids.value.map((id) => forge.viewPr(id));
  }
  const picked = pickBlockerPr(own.value, ownPr, linked);
  if (picked.ok) blockerPrCache.set(n, picked.pr);
  return picked;
}

/**
 * 外部 PR 的分支：开沙箱前同步到宿主机本地（沙箱从本地分支建 worktree，本地没有就会从 main 新建，丢掉对方的提交）。
 * 本地没有就从远端建；本地落后就快进；本地领先（上次没推上去）就保留；两边分叉就报错，交给人。
 * An external PR's branch: sync it to the host before opening the sandbox (the sandbox creates its worktree from the local branch; without one it branches from main and loses their commits).
 * Create it from the remote if missing; fast-forward if behind; keep it if ahead (last push didn't land); error out if diverged, leaving it to a human.
 */
async function syncExternalBranch(issue: Issue) {
  await gitRemoteOrThrow(["fetch", REMOTE, issue.branch]);
  const remote = `${REMOTE}/${issue.branch}`;
  if (!trySh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${issue.branch}`]).ok) {
    sh("git", ["branch", issue.branch, remote]);
  } else if (trySh("git", ["merge-base", "--is-ancestor", issue.branch, remote]).ok) {
    sh("git", ["branch", "-f", issue.branch, remote]);
  } else if (!trySh("git", ["merge-base", "--is-ancestor", remote, issue.branch]).ok) {
    throw new Error(
      t(
        `本地分支 ${issue.branch} 和 ${remote} 分叉了（PR 作者在 Sandcastle 处理期间推过提交？），请人合并后再跑。`,
        `Local branch ${issue.branch} has diverged from ${remote} (did the PR author push while Sandcastle was working?); have someone merge them, then rerun.`,
      ),
    );
  }
}

/**
 * PR 正文的两大块：验收说明（最前面的一节，准备段落 + `.pr-notes/验收说明.md`）与其余各节（restSections 的结果）。
 * The two parts of the PR body: acceptance notes (the first section: setup steps + `.pr-notes/验收说明.md`) and the remaining sections (from restSections).
 */
type PrNotes = { acceptance: string; rest: string };

/** pushAndOpenPr 的结果：reuse / created 带上 PR 号往下走；merged = forge 上这个分支的 PR 已经合了（没 push 也没新建），调用方直接跳过落地。 / The result of pushAndOpenPr: reuse / created carry the PR number onward; merged = the branch's PR is already merged on the forge (neither pushed nor filed anew), and the caller skips landing. */
type OpenedPr = { kind: "reuse" | "created"; id: string } | { kind: "merged"; id: string };

async function pushAndOpenPr(issue: Issue, notes: PrNotes, shots: string[]): Promise<OpenedPr> {
  // 建 PR 前先和 forge 对账（S08b，#259，ADR 0009「forge 为准」）：覆盖「PR 已建、本地状态还没写就崩」的窗口——
  // forge 上有 open 就沿用，有 merged 就按已合并处理（不 push、不新建，调用方跳过落地）；本地记的 PR 号不改变决定，
  // 只在 forge 上查不到时打一行日志。findPr 抛错照常抛出去，不吞成「没有 PR」去新建（会重复开 PR），交给外层 retryTransient。
  // Reconcile with the forge before creating the PR (S08b, #259, ADR 0009 "the forge wins"): this covers the "PR filed,
  // but the process crashed before the local state was saved" window — an open forge PR is reused, a merged one counts as
  // already merged (no push, no new PR; the caller skips landing); the locally recorded PR number never changes the
  // decision, only logging a line when the forge has neither. A throwing findPr propagates rather than being swallowed
  // into "no PR" (which would file a duplicate); the outer retryTransient handles it.
  const local = readDeliveryState(process.cwd(), issue.id);
  const decision = prDecision(forge.findPr(issue.branch, "open"), forge.findPr(issue.branch, "merged"), local);
  if (decision.kind === "merged") return decision;
  if (decision.kind === "create" && decision.stale !== undefined)
    console.log(
      t(
        `  ↻ #${issue.id} 本地记的 PR #${decision.stale} 在 forge 上查不到，按 forge 重建`,
        `  ↻ #${issue.id}: the locally recorded PR #${decision.stale} isn't on the forge; refiling per the forge`,
      ),
    );
  const pushed = await pushBranch(issue);
  if (!pushed.ok) throw new Error(`push ${issue.branch} ${t("失败：", "failed: ")}${gitFailureText(pushed.out)}`);
  if (decision.kind === "reuse") {
    const existing = decision.id;
    // 已有 PR：自己的分支替换正文里的「验收说明」一节，其余工具生成的各节（Review / Browser check / Gate…）整段换成本轮的，
    // 上一轮的结论只留在更新评论里；写完读回核对 Review 一节，和本轮不一致就不往下走（不合并）。
    // 外部 PR 不动别人写的正文，验收说明贴在评论里。
    // Existing PR: for our own branch, replace the acceptance notes section and wholesale-replace the tool-generated sections
    // (Review / Browser check / Gate…) with this round's; last round's conclusions live on only in the update comments.
    // After writing, read the body back and check the Review section; a mismatch stops the flow (no merge).
    // For an external PR, don't touch the author's body; post the acceptance notes as a comment.
    if (isExternal(issue)) {
      forge.commentPr(existing, `${M.prUpdated}\n\n## ${M.notesTitle}\n\n${notes.acceptance}\n\n${notes.rest}`, shots);
    } else {
      const body = forge.prBody(existing);
      forge.editPrBody(
        existing,
        replaceGenerated(replaceSection(body, M.notesTitle, `## ${M.notesTitle}\n\n${notes.acceptance}`), notes.rest),
        shots,
      );
      // 读回核对（编辑可能没保存上）：两边各取 Review 一节，去首尾空白、\r\n 归一后不一致就抛错，
      // 由落地的兜底打 stuck、评论原因，不会合并。文案避开 TRANSIENT 会匹配的词（不能被当临时错误重跑）。
      // Read-back check (the edit may not have stuck): take the Review section from both sides, and throw on mismatch after
      // trimming and normalizing \r\n; the landing guard then marks it stuck and comments why, so it won't merge.
      // The wording avoids words TRANSIENT matches (it must not be retried as a transient error).
      const norm = (s: string | undefined) => s?.replace(/\r\n/g, "\n").trim();
      if (norm(sectionOf(forge.prBody(existing), "Review")) !== norm(sectionOf(notes.rest, "Review"))) {
        throw new Error(
          t(
            `PR #${existing} 正文读回核对失败：Review 一节与本次结论不一致（编辑可能没有保存上），不合并。`,
            `PR #${existing} body read-back check failed: its Review section differs from this round's conclusion (the edit may not have stuck); not merging.`,
          ),
        );
      }
      forge.commentPr(existing, `${M.prUpdatedNotes}\n\n${notes.rest}`, shots);
    }
    return { kind: "reuse", id: existing };
  }
  // 外部 PR 不在这里新开：它被关了就说明人不要了。 / External PRs aren't reopened here: if it was closed, a human didn't want it.
  if (isExternal(issue))
    throw new Error(t(`分支 ${issue.branch} 上已经没有 open 的 PR，外部 PR 不由 Sandcastle 重开。`, `Branch ${issue.branch} no longer has an open PR; Sandcastle doesn't reopen external PRs.`));
  const commits = sh("git", ["log", `${targetRef(issue)}..${issue.branch}`, "--format=- %B"]);
  const body = `${forge.closingRef(issue.id)}\n\n## ${M.notesTitle}\n\n${notes.acceptance}\n\n${notes.rest}\n\n## Commits\n\n${commits}`;
  const id = forge.createPr({ base: issue.target, head: issue.branch, title: `${issue.title} (#${issue.id})`, body, attachments: shots });
  // S08d 强制中断点「pr」：PR 刚建好、PR 号还没写进本地状态——上面 prDecision 对账要处理的窗口。
  // The S08d forced crash point "pr": the PR just exists and its number isn't in the local state yet — the very window prDecision above reconciles.
  crashIf("pr");
  // 外部副作用：PR 一建好就把号写进本地交付状态（S08b）——这正是上面要对账的窗口；local 为 null（本轮没有本地状态）时不写，与 #258 的现状一致。
  // External side effect: the PR number goes into the local delivery state the moment it exists (S08b) — exactly the window
  // reconciled above; with local null (no local state this round) nothing is written, as in #258.
  if (local !== null) saveDeliveryState(process.cwd(), { ...local, pr: { id, state: "open" } });
  return { kind: "created", id };
}

/**
 * 记一条议题上失败事件（S09b，#274 各出口共用）：回读本地交付状态补 delivery / attempt / 产物引用，耗时没给就按交付开始推；
 * 阶段用调用方给的（这条出口发生在哪，调用方最清楚）。state 传已读到的（gate 的钩子，null 表示 knowingly 没有），
 * undefined 才自己回读。读状态等出错整条吞掉——事件只观测，绝不能影响控制流。
 * Record one ticket's failure event (shared by every exit, S09b #274): the local delivery state fills in delivery / attempt /
 * artifact references, with the duration derived from the delivery's start when not given; the phase is the caller's (it knows
 * where the exit happened). state takes an already-read state (gate's hook; null means knowingly none) and undefined means read
 * it here. Any failure reading the state drops the whole event — events observe, they never steer the flow.
 */
function recordIssueFailure(
  e: unknown,
  ctx: {
    issue: string;
    phase: string;
    class?: FailureClass;
    reason?: string;
    stderr?: string;
    exitCode?: number;
    notify?: NotifyEvent;
    retry?: number;
    durationMs?: number;
    state?: DeliveryState | null;
    profile?: string;
    until?: string;
    evidence?: string;
    /** 同一条交付的同一种失败只记一次（#868 落地重跑）。 / Record this delivery's same failure only once (#868 landing reruns). */
    once?: boolean;
    /**
     * 检查失败留 PR 时的失败检查名（#1411）：finishMerge 经 withMergeEvents 的 merge 阶段留 PR 出口给，rebase 补救路径
     * （rebaseAndMerge 经 recordFailedChecks，#1413）force-push 后检查没通过的 rebase 阶段出口也给；其余留 PR 不带。
     * Failed check names when a failed check leaves the PR (#1411): passed by finishMerge's merge-phase leave-PR exit via
     * withMergeEvents, and by the rebase-phase exit of the rebase rescue path (rebaseAndMerge via recordFailedChecks, #1413)
     * when the checks fail after the force-push; other leaves pass none.
     */
    checks?: string[];
  },
): void {
  try {
    const local = ctx.state === undefined ? readDeliveryState(process.cwd(), ctx.issue) : ctx.state;
    const ev = failureEventFor(e, {
      issue: ctx.issue,
      delivery: local?.delivery,
      attempt: local?.attempt,
      phase: ctx.phase,
      class: ctx.class,
      reason: ctx.reason,
      stderr: ctx.stderr,
      exitCode: ctx.exitCode,
      notify: ctx.notify,
      retry: ctx.retry,
      durationMs: ctx.durationMs ?? deliveryAgeMs(local?.delivery),
      artifacts: local?.artifacts,
      profile: ctx.profile,
      until: ctx.until,
      evidence: ctx.evidence,
      checks: ctx.checks,
    });
    // once（#868）：落地撞 forge 限流后从头重跑，同一条失败已经在事件文件里就不再记。 / once (#868): landing reruns from the top after a forge rate limit; an identical failure already in the events file isn't recorded again.
    if (ctx.once && failureRecorded(readEvents(process.cwd()), ev)) return;
    appendEvent(ev);
  } catch {
    // 读交付状态等出错只丢这一条事件 / a failure reading the delivery state only loses this one event
  }
}

/**
 * 认证失效记一条 credential 事件（S09b，#274）：onAuthDown 本身没有议题号、不改签名，两个调用点（build 的
 * untilAuthRecovered、prep 的 catch）各自包一层。#62 定了凭据失效只写终端、不发通知，这里也不带 notify。
 * Record a credential event on an auth outage (S09b, #274): onAuthDown itself carries no ticket id and keeps its signature,
 * so both call sites (build's untilAuthRecovered and prep's catch) wrap it. #62 decided dead credentials only go to the
 * terminal — no notification — so no notify here either.
 */
function recordAuthDown(issueId: string, phase: string, reason: string) {
  recordIssueFailure(reason, { issue: issueId, phase, class: "credential", reason: REASON.agentAuth });
}

/**
 * 教训沉淀三处接线共用的兜底（#1328）：recordLesson 抛错（候选文件读写失败等）只打一行警告——教训是旁路数据，
 * 绝不影响主流程；主流程的失败事件照常走 recordIssueFailure。
 * The fallback shared by the three lesson-learning call sites (#1328): a recordLesson throw (a candidates-file
 * read/write failure…) only warns — lessons are side data and must never touch the main flow, whose failure events
 * keep going through recordIssueFailure as usual.
 */
function recordLessonSafe(obs: LessonObservationInput): void {
  try {
    recordLesson(process.cwd(), obs, redactKnown);
  } catch (e) {
    console.warn(t(
      `  ⚠ 教训没写进 lessons-candidates.json（不影响主流程）：${String(e).slice(0, 300)}`,
      `  ⚠ Couldn't write the lesson to lessons-candidates.json (the main flow is unaffected): ${String(e).slice(0, 300)}`,
    ));
  }
}

function leaveForHuman(issue: Issue, pr: string, reason: string, event: { phase: string; class?: FailureClass; reason?: string; checks?: string[] } | null = { phase: "land" }, action?: string, notifyEvent: NotifyEvent = "leftForHuman") {
  forge.addLabel(issue.id, LABEL.prOpen);
  forge.commentPr(pr, M.notMerged(reason));
  // 通知不 await（forge 调用是同步的），失败只警告（notify.ts）。action 是「需要你做」段（#669），由调用方按出口拼好传入，只进通知。
  // 事件默认 leftForHuman；autoMerge 关闭的出口传 prAwaitingMerge（#1015，催办按 event#issue 记键），链接给 PR 而不是议题。
  // Not awaited (forge calls are synchronous); failures only warn (notify.ts). action is the "what you need to do" section (#669), assembled per exit by the caller and sent to the notification only.
  // The event defaults to leftForHuman; the autoMerge-off exits pass prAwaitingMerge (#1015, reminders key on event#issue), and the link points at the PR instead of the ticket.
  void notifier({ event: notifyEvent, issue: issue.id, url: notifyEvent === "prAwaitingMerge" ? actionPrLink(issue, pr) : forge.issueUrl?.(issue.id), reason, action });
  // 留给人的出口记一条失败事件（S09b，#274）：策略阻断（受保护路径、浏览器验收、reviewer 要求人审 #864）由调用方传
  // 显式 policy（必要时带固定英文 reason，#394）；已经写过同一次失败事件的调用点传 null，一条失败只记一条（本议题 decided 评论）。
  // The leave-for-human exit appends one failure event (S09b, #274): policy blocks (protected paths, the browser check, a
  // reviewer-requested human review #864) come in as an explicit policy from the caller (with a fixed English reason when
  // one applies, #394); call sites that already recorded this same failure pass null — one failure, one event (this ticket's decided comment).
  // event 里的 checks（#1411）是检查失败留 PR 的失败检查名，原样进事件；其余出口的 event 不带。 / An event's checks (#1411) are the failed check names of a failed-check leave; every other exit's event has none.
  if (event !== null) recordIssueFailure(reason, { issue: issue.id, phase: event.phase, class: event.class, reason: event.reason, notify: notifyEvent, checks: event.checks });
}

/** 「需要你做」段里的 PR 链接（#669）：从议题链接改写（leave-action.ts 的 prLink）；issueUrl 有缓存，各出口现取不贵。 / The PR link for the "what you need to do" section (#669): rewritten from the ticket link (prLink in leave-action.ts); issueUrl is cached, so per-exit calls are cheap. */
const actionPrLink = (issue: Issue, pr: string): string => prLink(forge.issueUrl?.(issue.id), issue.id, pr);

/**
 * 落地评论去重（#868 验收打回第 3 条，src/land-once.ts）：本进程已经发过的标记。撞 forge 限流后 untilForgeQuota 从头
 * 重跑 land，读 PR 评论失败时靠它兜底不重发。
 * Landing comment dedup (#868 review item 3, src/land-once.ts): markers this process already posted. After a forge
 * rate limit untilForgeQuota reruns land from the top; this is the backstop against reposting when reading the PR's comments fails.
 */
const landPostedMarks = new Set<string>();

/**
 * 落地评论去重的上下文：交付号和 PR 上宿主机身份写的评论正文（读不到为 undefined，只靠 landPostedMarks）。只认宿主机写的
 * （ADR 0006 / #189）：别人在 PR 上冒写标记不能把评论挡掉。
 * Context for landing comment dedup: the delivery and the host-written comment bodies on the PR (undefined when
 * unreadable, leaving only landPostedMarks). Only host-written ones count (ADR 0006 / #189): a marker forged on the PR
 * by someone else can't suppress the comment.
 */
type LandOnce = { delivery: string | undefined; bodies: readonly string[] | undefined };
function landOnceFor(issueId: string, pr: string): LandOnce {
  const delivery = readDeliveryState(process.cwd(), issueId)?.delivery;
  const read = attempt(() => {
    const view = forge.viewPr(pr);
    return view === null ? undefined : hostBodies(view.comments);
  });
  return { delivery, bodies: read.ok ? read.value : undefined };
}

/**
 * agent 代拍板过的议题：打 sandcastle:decided，把那些评论贴到 PR 上，人事后确认。平台出错只警告，不影响落地。
 * 标记只认宿主机和 agent 身份写的（decidedBodies），别人冒写的贴不上 PR（#189）。
 * Tickets where the agent made decisions: label sandcastle:decided and copy those comments to the PR for a human to confirm later. Forge errors only warn and don't block landing.
 * The marker honours only the host's and the agent's identities (decidedBodies); ones forged by anyone else don't reach the PR (#189).
 */
function reportDecisions(issueId: string, pr: string, once: LandOnce) {
  // 落地重跑（#868）时已经贴过就整段跳过，不再读议题评论。 / On a landing rerun (#868) skip the whole thing once posted, without rereading the ticket's comments.
  if (landPosted(once.bodies, landPostedMarks, "decisions", once.delivery)) return;
  const r = attempt(() => decidedBodies(forge.issueComments(issueId)));
  if (!r.ok) return console.warn(t(`  ⚠ 读 #${issueId} 的代拍板评论失败：`, `  ⚠ Reading #${issueId}'s decision comments failed: `) + r.out.slice(0, 200));
  const decisions = r.value.filter((body) => body.startsWith(DECIDED_MARK)).map((body) => body.slice(DECIDED_MARK.length).trim());
  if (!decisions.length) return;
  const label = attempt(() => forge.addLabel(issueId, LABEL.decided));
  let comment: ReturnType<typeof attempt<void>> = { ok: true, value: undefined };
  postLandOnce({ bodies: once.bodies, done: landPostedMarks, post: (body) => (comment = attempt(() => forge.commentPr(pr, body))).ok }, "decisions", once.delivery,
    `${M.decisions(decisions.length, issueId, LABEL.decided)}\n\n${decisions.map((d, n) => `<details><summary>${M.decisionN(n + 1)}</summary>\n\n${d}\n\n</details>`).join("\n\n")}`);
  for (const x of [label, comment]) if (!x.ok) console.warn(t(`  ⚠ #${issueId} 代拍板标记失败：`, `  ⚠ Marking #${issueId}'s decisions failed: `) + x.out.slice(0, 200));
  console.log(t(`  📝 #${issueId} 有 ${decisions.length} 个代拍板，打 ${LABEL.decided}`, `  📝 #${issueId} has ${decisions.length} agent decision(s); labelled ${LABEL.decided}`));
}

/**
 * review 会话的代拍板块代发成 issue 评论（#268 决定 1-a，ADR 0010 的例外）：review 不再自己写 forge，
 * 每轮 review 结束后取 stdout 里的 `<decided>…</decided>` 块（src/review-decided.ts）逐条发。配了 agentApp
 * 且 forge 支持 commentIssueAs（GitHub）时用 agent token 发——decidedBodies 认 agent 身份，正文不用转义；
 * 否则（没配 agentApp、GitLab 没有 commentIssueAs、取 token 失败）退回宿主机身份 commentIssue，正文里的
 * `<!--` 一律转义（decidedComment 的 escape），免得被当成宿主机写的标记（#189）。每次发送包 attempt、
 * 失败只记日志，不让 review 失败——评论没发出去最多少一条代拍板记录，落地时 reportDecisions 只认议题上已有的。
 * Proxy-post the review session's decision blocks as issue comments (#268 decision 1-a, ADR 0010's exception):
 * review no longer writes to the forge itself; after each review round the `<decided>…</decided>` blocks from stdout
 * (src/review-decided.ts) are posted one by one. With agentApp configured and a forge supporting commentIssueAs
 * (GitHub) they go out under the agent token — decidedBodies honours the agent identity, so the body needs no
 * escaping; otherwise (no agentApp, GitLab without commentIssueAs, token minting failed) it falls back to the host's
 * commentIssue with every `<!--` in the body escaped (decidedComment's escape) so it can't pass for a host-written
 * marker (#189). Each post is wrapped in attempt and only logs on failure — a lost comment at most drops one decision
 * record, and reportDecisions on landing honours only what's already on the ticket.
 */
async function postDecided(issueId: string, stdout: string) {
  for (const block of decidedBlocks(stdout)) {
    const as = forge.commentIssueAs;
    let token: string | undefined;
    if (agentTokens && as) {
      try {
        token = await agentTokens.get();
      } catch (e) {
        // attempt 包不住 async，取 token 单独 try/catch；失败不发阻断，退宿主机身份。
        // attempt can't wrap async, so the token fetch gets its own try/catch; a failure falls back to the host identity.
        console.warn(t(
          `  ⚠ #${issueId} 取 agent token 失败，代拍板评论改用宿主机身份发：${e instanceof Error ? e.message : e}`,
          `  ⚠ #${issueId}: minting the agent token failed, posting the decision comment as the host instead: ${e instanceof Error ? e.message : e}`,
        ));
      }
    }
    const r = token !== undefined && as
      ? attempt(() => as(issueId, decidedComment(block, DECIDED_MARK, false), token))
      : attempt(() => forge.commentIssue(issueId, decidedComment(block, DECIDED_MARK, true)));
    if (!r.ok) console.warn(t(`  ⚠ #${issueId} 的代拍板评论没发出去：${r.out}`, `  ⚠ #${issueId}: couldn't post the decision comment: ${r.out}`));
  }
}

/**
 * review / re-review 会话注入的议题上下文（#268 之三）：以宿主机身份读本议题、评论、PR 意见和引用的议题，
 * 拼成 {{TICKET_CONTEXT}} 的 Markdown，会话不再自己调 forge 读。读取和失败的出口都在 review-context.ts 的
 * gatherTicketContext（每次读取单独 try/catch，失败一行终端警告加一条 errors.log；本议题正文 GraphQL 和 REST
 * 都读不到时按退避表就地重读，用完仍失败抛 TRANSIENT 认得出的错误、由外层 retryTransient 重跑 build，
 * #675、#925），这里只组装依赖。评论的过滤在 review-context.ts（isTrustedAuthor + 代拍板标记，ADR 0006 / #189）。
 * The ticket context injected into review / re-review sessions (#268 part 3): reads this ticket, its comments, PR
 * feedback and the referenced tickets as the host identity, and assembles the {{TICKET_CONTEXT}} Markdown — sessions
 * no longer read the forge themselves. The reads and the failure sinks live in review-context.ts's
 * gatherTicketContext (each read in its own try/catch; a failure costs one terminal warning line plus one errors.log
 * entry; when this ticket's body fails via both GraphQL and REST it is re-read in place through the backoff table,
 * and once that runs out the error thrown is one TRANSIENT recognizes, for the outer retryTransient to rerun the
 * build, #675, #925); this only wires up the dependencies. Comment filtering lives in review-context.ts
 * (isTrustedAuthor plus the decision marker, ADR 0006 / #189).
 */
async function ticketContext(issueId: string): Promise<string> {
  return gatherTicketContext(
    issueId,
    {
      issue: (id) => forge.issue(id),
      issueComments: (id) => forge.issueComments(id),
      viewerLogin: () => forge.viewerLogin(),
      prFor,
      prReviewComments: (prId) => forge.prReviewComments(prId),
      sleep: (ms) => sleepUntil(Date.now() + ms),
      warn: console.warn,
      logError: (what, e) => logErrorDetail(ERROR_LOG, what, e, appendFileSync),
    },
    { trusted: isTrustedAuthor, agentLogins, decidedMark: DECIDED_MARK },
  );
}

function markStuck(issueId: string, reason: string, event: { phase: string; class?: FailureClass } | null = { phase: "land" }, action?: string, commentSuffix = "") {
  forge.addLabel(issueId, LABEL.stuck);
  // commentSuffix 只拼进评论正文（#723：超限 PR 随评论发一次的隐藏标记），不进 notifier 的 reason 和失败
  // 事件——隐藏标记不能漏进通知文本。
  // commentSuffix is appended to the comment body only (#723: the hidden marker an over-limit PR posts once with
  // it), never into the notifier's reason or the failure event — hidden markers must not leak into notification text.
  forge.commentIssue(issueId, M.stuck(reason) + commentSuffix);
  // 通知不 await（forge 调用是同步的），失败只警告（notify.ts）。action 不传时给通用重来办法（去掉 stuck）：
  // 调度、build 被拒、noChange、PR 已合并、prep 超限这些出口都至少带上它（#670）。
  // Not awaited (forge calls are synchronous); failures only warn (notify.ts). Without an explicit action the
  // generic rerun note (remove stuck) is used: scheduling, rejected builds, noChange, already-merged PR and prep
  // limits all carry at least that (#670).
  void notifier({ event: "stuck", issue: issueId, url: forge.issueUrl?.(issueId), reason, action: action ?? stuckAction({ kind: "retry", stuckLabel: LABEL.stuck }, M) });
  // 打 stuck 的出口记一条失败事件（S09b，#274）；已经写过同一次失败事件的调用点（landTicket rejected、prep 的
  // 预算 / 时长分支）传 null，一条失败只记一条（本议题 decided 评论）。
  // The stuck exit appends one failure event (S09b, #274); call sites that already recorded this same failure
  // (landTicket's rejected branch, prep's budget / timeout branches) pass null — one failure, one event (this ticket's decided comment).
  if (event !== null) recordIssueFailure(reason, { issue: issueId, phase: event.phase, class: event.class, notify: "stuck" });
}

/** PR 上以这个开头的评论或 review 正文表示「打回 Sandcastle」（作者不能对自己的 PR 点 Request changes）。 */
const REVISE_COMMAND = "/sandcastle";

/**
 * 等人审的议题：PR 上有晚于分支最新提交的打回信号（`/sandcastle` 开头的评论或 review，或别人点的
 * Request changes）→ 去掉 issue 的 pr-open，让它回到 plan。比较时间是为了不重复回流：
 * Sandcastle 改完推上新提交后，同一条意见不再算数。
 * 候选不只来自 pr-open 标签列表（索引有延迟，会漏议题，#524）：也看开着的 `sandcastle/issue-*` PR 列表，
 * 分组和筛信号在 src/issue-lists.ts；可信作者判断仍在这里（#80）。
 * Tickets under review: a send-back signal on the PR newer than the branch's latest commit (a comment or review starting with `/sandcastle`, or someone else's
 * Request changes) → remove the issue's pr-open so it returns to plan. Comparing times avoids repeated send-backs:
 * once Sandcastle pushes new commits, the same feedback no longer counts.
 * Candidates come not only from the pr-open label listing (its index lags and misses tickets, #524) but also from the
 * open `sandcastle/issue-*` PR listing; grouping and signal filtering live in src/issue-lists.ts, while the
 * trusted-author judgement stays here (#80).
 */
function reopenRequestedRevisions() {
  // 候选取三路的并集（#524）：按标签的列表可能漏掉带 pr-open 的议题（索引延迟，去掉再加回标签也没用），PR
  // 列表是另一个索引；PR 路径找到的议题必须仍在 picked 列表里（scope 过滤的同一口径，ADR 0014）、且标签带
  // pr-open，已经回流、去掉了 pr-open 的议题才不会每轮重复回流、重复评论。
  // Candidates are the union of three paths (#524): the label-based listing can miss a pr-open ticket (index lag;
  // removing and re-adding the label doesn't help), while the PR listing is a different index; a ticket found via the
  // PR path must still be in the picked listing (the same scope filtering, ADR 0014) and carry pr-open, so a ticket
  // already sent back — pr-open removed — isn't re-sent and re-commented every pass.
  const prOpenListed = listIssues([LABEL.prOpen], [LABEL.stuck]);
  const picked = listIssues([LABEL.picked]);
  const openPrs = attempt(() => forge.listOpenPrs?.("sandcastle/issue-") ?? []);
  if (!openPrs.ok)
    console.warn(t("  ⚠ 列开着的 PR 失败，打回检查只看标签列表：", "  ⚠ Listing open PRs failed; the send-back check uses only the label listing: ") + openPrs.out.slice(0, 200));
  // 判打回信号的新旧要认宿主机发的 rebase-from 标记（#914，口径见 freshSendBacks）：宿主机身份读不出来时
  // 这一轮整个跳过打回检查（同上面 prep-base 失败的口径——宁可少回流，也不按「看不到标记」的残缺口径回流），
  // 下一轮重试；合并侧由 humanMergeGate 独立兜住（同样读不出身份时按读失败留 PR）。身份的读取和 fail-closed
  // 判定在 merge-flow.ts 的 sendBacksAsHost（评审抽出），这里只接线、发警告。
  // Judging a send-back's freshness reads the host's rebase-from markers (#914; see freshSendBacks): when the host
  // identity can't be read, skip the whole send-back check this pass (the same rule as the prep-base failure above —
  // fewer requeues beat requeuing under a partial rule that can't see markers) and retry next pass; the merge side is
  // held independently by humanMergeGate (which also treats an unreadable identity as a read failure). The identity
  // read and the fail-closed decision live in merge-flow.ts's sendBacksAsHost (extracted by the review); this only
  // wires it and prints the warning.
  const back = sendBacksAsHost(forge);
  if (!back.ok) {
    console.warn(t("  ⚠ 查宿主机登录名失败，这一轮跳过打回检查：", "  ⚠ Looking up the host login failed; skipping the send-back check this pass: ") + back.error.slice(0, 200));
    return;
  }
  for (const issueId of reopenCandidates(prOpenListed, picked, openPrs.ok ? openPrs.value : [], LABEL)) {
    if (!allowed(issueId)) continue;
    const pr = prFor(issueId);
    if (!pr) continue;
    // 只认可信作者的打回：外部用户的 /sandcastle 和 Request changes 不让议题回流（#80）。查权限出错只警告，这一轮跳过。
    // Only trusted authors can send a ticket back: outside users' /sandcastle and Request changes don't requeue it (#80). Permission lookup errors only warn and skip this pass.
    // 先按时间筛，只对晚于最新提交的信号查权限；截止时间认 rebase-from 标记（#914），宿主机身份在组装时烧进
    // 去（sendBacksAsHost）。 / Filter by time first, so only signals newer than the latest commit need a permission lookup; the cutoff honours rebase-from markers (#914), with the host identity baked in at assembly (sendBacksAsHost).
    const fresh = back.fresh(pr, REVISE_COMMAND);
    const sentBack = attempt(() => fresh.some((s) => isTrustedAuthor(s.author)));
    if (!sentBack.ok) {
      console.warn(t(`  ⚠ #${issueId} 查打回人的权限失败，这一轮跳过：`, `  ⚠ #${issueId}: checking who sent it back failed; skipping this pass: `) + sentBack.out.slice(0, 200));
      continue;
    }
    if (!sentBack.value) continue;
    // 列表滞后（#524）：议题其实已关闭（宿主机手动合并后索引还报 OPEN）时不回流，免得对已合并的 PR 留言、
    // 下一轮又把它当候选。查询出错时 issueState 按 open 处理，行为退回现状。
    // Stale listing (#524): a ticket that is actually closed (the index still says OPEN after a manual merge on the
    // host) isn't requeued, avoiding a comment on a merged PR and a ghost candidate next pass. A failed lookup counts
    // as open in issueState, falling back to today's behaviour.
    if (issueState(issueId) !== "open") {
      console.log(t(`  ↺ #${issueId} 收到打回信号，但议题已关闭（列表滞后），不回流`, `  ↺ #${issueId} has a send-back signal but is already closed (stale listing); not requeued`));
      continue;
    }
    // 一并去掉 waiting-main：它只表示「其他关卡都过了、只被 main-broken 挡住」，打回后议题离开这个状态；
    // 残留的话，重新实现后因别的原因留下的 PR 会被 resumeWaitingMain 自动合并（#86）。去 waiting-main 出错只警告。
    // Also remove waiting-main: it only means "every other gate passed; held only by main-broken", and a send-back leaves that state;
    // if it lingered, a PR left for another reason after reimplementing would be auto-merged by resumeWaitingMain (#86). Errors removing waiting-main only warn.
    const [stateLabel, waitingLabel] = labelsToRemoveOnLeave(LABEL, "prOpen");
    const unlabel = attempt(() => forge.removeLabel(String(issueId), stateLabel));
    if (!unlabel.ok) console.warn(t(`  ⚠ #${issueId} 去掉 ${stateLabel} 失败：`, `  ⚠ #${issueId}: removing ${stateLabel} failed: `) + unlabel.out.slice(0, 200));
    const unwait = attempt(() => forge.removeLabel(String(issueId), waitingLabel));
    if (!unwait.ok) console.warn(t(`  ⚠ #${issueId} 去掉 ${waitingLabel} 失败：`, `  ⚠ #${issueId}: removing ${waitingLabel} failed: `) + unwait.out.slice(0, 200));
    forge.commentPr(pr.id, M.reopened);
    console.log(t(`  ↺ #${issueId} 收到打回（PR #${pr.id}），重新排队`, `  ↺ #${issueId} was sent back (PR #${pr.id}); requeued`));
  }
}

/**
 * main-broken 修好后的恢复（#86，ADR 0007「恢复」）：带 waiting-main + pr-open 的议题，没有开着的
 * main-broken 挡住时自动回到合并流程——打 merging、去 pr-open，交给下面恢复 merging 的循环（同一轮接手），
 * 在 resumeMerging 里强制 rebase、重跑门槛后合并。
 * 标签顺序：先加 merging、再去 pr-open。中途崩了的议题同时带两个标签，恢复循环会排除它，但这里的筛选
 * 不排除 merging，下一轮会把 pr-open 去掉补完；反过来先去 pr-open 的话，崩了会被 plan 重新实现。
 * 打 merging 失败时同理不去 pr-open（shouldRemovePrOpenOnResume），下一轮再试。
 * 恢复前先认领（#405、ADR 0014）：打 merging、去 pr-open 也会被两个进程同时做；没认上就留给持有方，打 merging 失败时释放。
 * 挡不挡按候选自己的目标分支算（mainBrokenHolding，#602、ADR 0016）：branch:A 的 main-broken 议题不挡别的分支的恢复。
 * 列 main-broken 议题出错、或候选的目标分支算不出（多个 branch: 标签、名字不合法）时这一轮不恢复（fail-closed，和挡住时的判定同口径）。
 * The resume after main-broken was fixed (#86, ADR 0007 "Resume"): tickets with waiting-main + pr-open and no open
 * main-broken holding them go back to the merge flow — labelled merging, pr-open removed — and the merging-resume
 * loop below picks them up in the same pass, where resumeMerging forces the rebase and reruns the gate before merging.
 * Label order: merging on first, pr-open off second. A ticket crashed in between carries both labels; the resume loop
 * skips it, but the filter here doesn't exclude merging, so the next pass finishes removing pr-open. Removing pr-open
 * first would let plan reimplement a crashed ticket. Likewise, if adding merging fails pr-open stays on
 * (shouldRemovePrOpenOnResume) and the next pass retries. The resume claims the ticket first (#405, ADR 0014): marking
 * merging and removing pr-open are also done by both processes at once; a failed claim leaves the ticket to the holder,
 * and a failed markMerging releases. The hold is judged per the candidate's own target branch (mainBrokenHolding, #602,
 * ADR 0016): a branch:A main-broken ticket doesn't hold resumes onto other branches. A main-broken listing error, or a
 * candidate whose target branch won't resolve (several branch: labels, an illegal name), skips resuming for the pass
 * (fail-closed, the same call the hold itself makes).
 */
function resumeWaitingMain() {
  const open = attempt(() => forge.listOpenIssues([LABEL.mainBroken]));
  if (!open.ok) {
    console.warn(t(`  ⚠ 查开着的 ${LABEL.mainBroken} 议题失败，这一轮不恢复 waiting-main：`, `  ⚠ Listing open ${LABEL.mainBroken} tickets failed; not resuming waiting-main tickets this pass: `) + open.out.slice(0, 200));
    return;
  }
  const candidates = listIssues([LABEL.picked, LABEL.waitingMain, LABEL.prOpen], [LABEL.stuck]);
  // 逐个候选算目标分支（#602、ADR 0016），再按它筛开着的 main-broken 议题（mainBrokenHolding）：branch:A 的议题
  // 不挡别的分支的恢复。算不出目标（多个 branch: 标签、名字不合法）就跳过这个、这一轮不恢复（fail-closed）。
  // Resolve each candidate's target branch (#602, ADR 0016) and filter the open main-broken tickets by it
  // (mainBrokenHolding): a branch:A ticket doesn't hold resumes onto other branches. An unresolvable target (several
  // branch: labels, an illegal name) skips the ticket for this pass (fail-closed).
  const resumable = candidates
    .filter((c) => {
      const target = attempt(() => resolveTargetBranch(c, project.branches ?? [], BASE_BRANCH));
      return target.ok && resumableWaitingMain([c], mainBrokenHolding(open.value, target.value, BASE_BRANCH)).length > 0;
    })
    .map((c) => c.number)
    .filter((n) => allowed(n) && !running.has(String(n)));
  for (const n of resumable) {
    // 认领（#405、ADR 0014）：打 merging、去 pr-open 这两步仍会被两个进程同时做，先认领；没认上（被别的
    // 进程持有或出错）就留给持有方。认领成功、恢复成功时不在这里释放：同一轮下面的 merging 恢复循环调
    // start，开头的 claimTicket 被 claimed 集合短路放行，由 start 的 finally 释放。
    // Claim first (#405, ADR 0014): marking merging and removing pr-open are still done by both processes at once, so
    // claim before them; a failed claim (held elsewhere or an error) leaves the ticket to the holder. On a successful
    // claim and recovery there is no release here: the merging-resume loop below calls start on the same pass, whose
    // leading claimTicket short-circuits through the claimed set, and start's finally releases.
    if (!claimTicket(String(n), true)) continue;
    // 打 merging 失败就不去 pr-open，下一轮再试：否则议题只剩 picked，会被 plan 重新实现，带着 waiting-main 留下的新 PR 会被自动合并。
    // If adding merging failed, keep pr-open and retry next pass: otherwise plan would reimplement the ticket and a new PR left with waiting-main would be auto-merged.
    // 这时还要释放认领：议题还带 pr-open，下面的 merging 恢复循环捡不到它，不释放的话认领会挂到 TTL 过期。
    // Release the claim too: the ticket still carries pr-open, so the merging-resume loop below won't pick it up; without a release the claim hangs until the TTL passes.
    if (!shouldRemovePrOpenOnResume(markMerging(String(n), true))) {
      releaseTicket(String(n));
      continue;
    }
    const off = attempt(() => forge.removeLabel(String(n), LABEL.prOpen));
    if (!off.ok && !issueClosed(String(n)))
      console.warn(t(`  ⚠ 去掉 #${n} 的 ${LABEL.prOpen} 失败：`, `  ⚠ Removing ${LABEL.prOpen} from #${n} failed: `) + off.out.slice(0, 200));
  }
}

/**
 * 集成分支自动同步 baseBranch（#604、ADR 0016；开关 project.syncBranches，默认开）：每轮调度对「有在做议题」
 * 的集成分支各调一次 syncTargetBranch——落后就合进一个以集成分支为第一父、base 为第二父的合并提交（不是
 * rebase，父议题 #585 的要求）并普通推送；有冲突只打警告、不推送，随后开 ready-for-human 议题交人解决（#605：
 * 按正文标记在同一分支内去重，列议题失败这一轮不开）。同步前先看开着的
 * main-broken 议题：base 坏了（或议题的目标解析不出来，fail-closed）这一轮不同步，不把已知坏掉的 base 合并进
 * 集成分支（mainBrokenHolding 以 base 为目标筛，同 resumeWaitingMain 的口径）；列议题失败同样不同步。
 * 判断不了「有在做议题」之外还有哪些集成分支在用，只同步 running 里的目标（其余分支等有议题在做时自然同步）。
 * Auto-sync integration branches with the baseBranch (#604, ADR 0016; the project.syncBranches switch, on by
 * default): every scheduling pass calls syncTargetBranch once per integration branch that has tickets in flight —
 * when behind, a merge commit goes in with the integration branch as the first parent and the base as the second
 * (not a rebase; the parent ticket #585 requires it) and is pushed normally; a conflict only warns without pushing,
 * then opens a ready-for-human ticket for a human to resolve (#605: deduplicated per branch by the body marker; a
 * listing failure opens nothing this pass). Before syncing, the open main-broken tickets are checked: with the base
 * broken (or a ticket's target unresolvable, fail-closed) the pass skips syncing, not merging a base known to be
 * broken into integration branches (mainBrokenHolding filtered for the base as the target, the same call as
 * resumeWaitingMain); a listing failure skips too. Which integration branches are in use beyond "tickets in flight"
 * can't be told, so only running's targets sync (other branches sync naturally once they carry a ticket).
 */
function syncIntegrationBranches() {
  if (project.syncBranches === false) return;
  const targets = [...new Set([...running.values()].map((i) => i.target).filter((x) => x !== BASE_BRANCH))];
  if (targets.length === 0) return;
  const open = attempt(() => forge.listOpenIssues([LABEL.mainBroken]));
  if (!open.ok) {
    console.warn(t(`  ⚠ 查开着的 ${LABEL.mainBroken} 议题失败，这一轮不同步集成分支：`, `  ⚠ Listing open ${LABEL.mainBroken} tickets failed; not syncing integration branches this pass: `) + open.out.slice(0, 200));
    return;
  }
  if (mainBrokenHolding(open.value, BASE_BRANCH, BASE_BRANCH).length > 0) {
    console.log(t(`  ⏸ ${BASE_BRANCH} 上有开着的 ${LABEL.mainBroken} 议题，这一轮不同步集成分支`, `  ⏸ An open ${LABEL.mainBroken} ticket on ${BASE_BRANCH}; not syncing integration branches this pass`));
    return;
  }
  const conflicts: { target: string; files: string[] }[] = [];
  for (const target of targets) {
    const r = syncTargetBranch(target, BASE_BRANCH, REMOTE);
    if (r.status === "synced") console.log(t(`  🔀 集成分支 ${target} 已同步 ${BASE_BRANCH}`, `  🔀 Integration branch ${target} synced with ${BASE_BRANCH}`));
    else if (r.status === "conflict") {
      console.warn(t(`  ⚠ 集成分支 ${target} 合并 ${BASE_BRANCH} 有冲突，未推送（冲突文件：${(r.files ?? []).join("、")}）`, `  ⚠ Merging ${BASE_BRANCH} into ${target} conflicts; not pushed (conflicting files: ${(r.files ?? []).join(", ")})`));
      conflicts.push({ target, files: r.files ?? [] });
    } else if (r.status === "failed") console.warn(t(`  ⚠ 同步集成分支 ${target} 失败：`, `  ⚠ Syncing integration branch ${target} failed: `) + (r.warn ?? "").slice(0, 200));
  }
  if (conflicts.length === 0) return;
  // 冲突的分支这一轮统一新建议题（列议题只做一次，不按分支重复列）：每开一个 ready-for-human 议题，同分支已有
  // 开着的（按正文标记，人处理时可能先去掉 ready-for-human）不重复开；列议题失败这一轮不开（fail-closed，下
  // 一轮再试）。议题不带 Sandcastle / ready-for-agent，不进自动流水线。人关了议题但冲突还在时下一轮会再开。
  // Conflicting branches are ticketed together here (one listing, not one per branch): each gets a
  // ready-for-human ticket; an open one for the same branch (by the body marker — a human may drop
  // ready-for-human while working on it) means no duplicate; a listing failure opens nothing this pass
  // (fail-closed, retried next pass). The ticket carries no Sandcastle / ready-for-agent, so it stays out of the
  // pipeline. If a human closes the ticket while the conflict remains, the next pass opens one again.
  const listed = attempt(() => forge.listOpenIssues([LABEL.syncConflict]));
  if (!listed.ok) {
    console.warn(t(`  ⚠ 查开着的 ${LABEL.syncConflict} 议题失败，这一轮不开同步冲突议题：`, `  ⚠ Listing open ${LABEL.syncConflict} tickets failed; not opening sync-conflict tickets this pass: `) + listed.out.slice(0, 200));
    return;
  }
  // GitHub 新建议题要求标签先存在，第一次开出来时顺带建（颜色与 doctor 的 LABEL_META 一致）。 / GitHub requires
  // a label to exist before an issue can carry it; created on first use (color matching doctor's LABEL_META).
  attempt(() => forge.ensureLabel(LABEL.syncConflict, "e11d21", M.syncConflictLabelDesc));
  for (const { target, files } of conflicts) {
    if (!shouldOpenSyncConflict(listed, target)) continue;
    const created = attempt(() =>
      forge.createIssue({
        title: M.syncConflictTitle(target, BASE_BRANCH),
        body: M.syncConflictBody(target, BASE_BRANCH, files, syncConflictMarker(target)),
        labels: [LABEL.syncConflict, LABEL.readyForHuman],
      })
    );
    if (created.ok) console.log(t(`  🧾 集成分支 ${target} 同步冲突已新建议题：${created.value}`, `  🧾 Opened a sync-conflict ticket for integration branch ${target}: ${created.value}`));
    else console.warn(t(`  ⚠ 为集成分支 ${target} 开同步冲突议题失败：`, `  ⚠ Opening a sync-conflict ticket for integration branch ${target} failed: `) + created.out.slice(0, 200));
  }
}

/**
 * 门槛里重跑才通过的测试文件：按报错签名去重后新建议题（带 Sandcastle，下次调度自动 prep + 修）。
 * 同签名（同根因落在不同文件）只开一个；已有同签名、或标题 `偶发失败：<文件>` 相同的老议题，
 * 就在那个议题上追加一次出现记录，不重复新建议题。只是超时 / 连不上、且同一文件 7 天内第一次出现的，
 * 只记进 FLAKY_FILE、不新建议题（规则见 guide.ts 的 flakyTriage）。返回议题号与只记录的文件，写进 PR 评论。
 * 只被实现门槛的落地调用（source 是议题号）；PR 验收的门槛不新建议题——重跑才过的文件只写进验收报告
 * （guide.ts 的 rerunPassedFiles，#720 验收意见 2：门槛输出来自不可信的 PR 代码，伪造的 GATE_FLAKY 不能
 * 让宿主机拿自己的 token 新建议题）。
 * Test files that passed only on a gate rerun: open tickets deduped by error signature (with Sandcastle, so the next pass preps and fixes them).
 * One ticket per signature (one root cause across files); when an old ticket has the same signature or the title `偶发失败：<file>`,
 * append an occurrence to it instead of opening another. Plain timeouts / connection failures seen for the first time in 7 days for that file
 * are only recorded in FLAKY_FILE, without a ticket (rules in flakyTriage in guide.ts). Returns ticket numbers and recorded-only files for the PR comment.
 * Called only by the implement gate's landing (source is the ticket number); the PR-acceptance gate opens no
 * tickets — its rerun-passed files only go into the acceptance report (rerunPassedFiles in guide.ts, #720
 * acceptance review item 2: the gate output is untrusted PR code, and a forged GATE_FLAKY must not make the host
 * open tickets with its own token).
 */
const FLAKY_FILE = ".sandcastle/logs/flaky.json";
function reportFlaky(source: string, pr: string, gateOutput: string): { tickets: string[]; deferred: string[] } {
  // 单元测试和后面一段各可能重跑通过一次（两个 GATE_FLAKY）：每段重跑前列出的文件都要算上（guide.ts 的
  // rerunPassedFiles，PR 验收的门槛与这里共用同一抽取）
  // The unit tests and the later stage may each pass on a rerun (two GATE_FLAKY): count the files listed before each
  // rerun (rerunPassedFiles in guide.ts; the PR-acceptance gate shares the same extraction)
  const parts = gateOutput.split("GATE_FLAKY");
  const after = parts.slice(1).join("\n");
  const files = rerunPassedFiles(gateOutput, project.gate.testFile);
  if (files.length === 0) return { tickets: [], deferred: [] };
  attempt(() => forge.ensureLabel(LABEL.flaky, "fbca04", M.flakyLabelDesc));
  const open = forge.listOpenIssues([LABEL.flaky]);
  const seen = M.flakySeen(source, pr);
  const summary = `\`\`\`\n${after.trim().slice(0, 3000)}\n\`\`\``;
  // 当时的环境：判断是不是负载 / 并发问题时先看这个
  // The environment at the time: check this first when judging whether it's a load / concurrency problem
  const others = [...running.values()].filter((i) => i.id !== source).map((i) => `#${i.id}`);
  const load = loadavg().map((n) => n.toFixed(1)).join(" / ");
  const env = M.flakyEnv(others, load, cpus().length);
  // 分组、签名标记、标题与已有议题的匹配见 guide.ts 的 flakyTickets；开不新建议题见 flakyTriage；正文见项目配置 texts.flakyIssueBody。
  // Grouping, signature markers, titles and matching existing tickets: flakyTickets in guide.ts; whether to open: flakyTriage; body: the project's texts.flakyIssueBody.
  let history: FlakySighting[] = [];
  try {
    history = JSON.parse(readFileSync(FLAKY_FILE, "utf8")) as FlakySighting[];
  } catch {}
  const triage = flakyTriage(flakyTickets(files, after, open, project.gate.testFile, M), history, source, new Date());
  writeFileSync(FLAKY_FILE, `${JSON.stringify(triage.history, null, 1)}\n`);
  const deferred = triage.deferred.flatMap((g) => g.files);
  if (deferred.length)
    console.log(
      t(
        `  ⚠ #${source} 门槛偶发超时 / 连接失败，7 天内第一次，只记录不新建议题：${deferred.join("、")}`,
        `  ⚠ #${source} gate had a flaky timeout / connection failure, the first in 7 days; recorded without a ticket: ${deferred.join(", ")}`,
      ),
    );
  // 同一文件 7 天内之前的出现（超时类第二次出现才新建议题，议题里列出前几次，方便判断是不是同一个环境时段）
  // Earlier occurrences of the same file within 7 days (timeouts open a ticket on the second occurrence, and the ticket lists the earlier ones to judge whether it's the same environmental window)
  const prior = (groupFiles: string[]) => {
    const seenAt = history.filter((h) => groupFiles.includes(h.file)).map((h) => M.flakyPriorItem(h.at.slice(0, 16), h.issue, h.file));
    return seenAt.length ? M.flakyPrior(seenAt) : "";
  };
  const tickets = triage.ticket.map(({ files: groupFiles, marker, title, existing }) => {
    const list = M.list(groupFiles.map((f) => `\`${f}\``));
    if (existing !== undefined) {
      const again = M.flakyAgain(seen, marker ? list : undefined);
      forge.commentIssue(String(existing), `${again}${env}${M.flakyFirstFailure}\n\n${summary}`);
      return `#${existing}`;
    }
    const body = project.texts.flakyIssueBody({ files: groupFiles, seen, env, prior: prior(groupFiles), summary });
    const id = forge.createIssue({
      title, body: marker ? `${body}\n${marker}` : body, labels: [LABEL.flaky, LABEL.picked, LABEL.readyForAgent],
    });
    // 同一组的议题开了不止一个（两个进程同时新建议题的竞态，#405、ADR 0014 决定 3A）：重新列一遍，关掉号大的、
    // 评论注明重复；号小的一定留下——两边重新列议题拿到同一组号码、算出的「要关的」集合一致（可能都去关同一
    // 一个，失败只警告）。PR 评论只报留下的那个，不指向已关掉的议题。列议题失败就跳过去重：同组两个议题同时开着
    // 不挡任何合并，下次出现会追加到其中一个上。
    // More than one ticket open for the same group (two processes racing to open one, #405, ADR 0014 decision 3A):
    // re-list, close the higher-numbered ones with a duplicate note; the lowest always survives — both sides re-list
    // the same numbers and compute the same to-close set (they may both close the same one; failures only warn). The
    // PR comment names only the survivor, never a closed one. A listing failure skips the dedup: two open tickets of
    // one group hold no merges, and the next occurrence appends to one of them.
    const same = attempt(() => forge.listOpenIssues([LABEL.flaky]));
    if (!same.ok) return `#${id}`;
    const group = same.value
      .filter((i) => (marker ? i.body.includes(marker) : i.title === title))
      .map((i) => i.number);
    const min = group.length ? Math.min(...group) : Number(id);
    for (const n of duplicatesToClose(group)) {
      const close = attempt(() => forge.closeIssue(String(n), M.duplicateOf(String(min))));
      if (!close.ok) console.warn(t(`  ⚠ 关重复的偶发失败议题 #${n} 失败：`, `  ⚠ Closing duplicate flaky ticket #${n} failed: `) + close.out.slice(0, 200));
    }
    return `#${min}`;
  });
  return { tickets, deferred };
}

// ---------------------------------------------------------------------------
// Build one issue inside its own sandbox
// 在独立沙箱里构建一个议题
// ---------------------------------------------------------------------------

type Sandbox = Awaited<ReturnType<typeof sandcastle.createSandbox>>;
type RunAgent = (phase: Phase, name: string, fn: (agent: sandcastle.AgentProvider, profile: Profile) => Promise<sandcastle.SandboxRunResult>, meta?: { handoff?: boolean }) => Promise<sandcastle.SandboxRunResult>;
/**
 * 预算数字渲染成 promptArgs 的 "150k" 口径（#826）：Math.round 到千位。不用 formatK——那边是 "150.0k"，给用量表用的。
 * A budget figure renders as promptArgs' "150k" form (#826): Math.round to thousands. Not formatK — that one gives "150.0k" for the usage table.
 */
const budgetK = (n: number) => Math.round(n / 1000) + "k";
/**
 * 评审的结果，门槛和 PR 正文要用。恢复时（#49）runs 为空，其余来自议题上的标记评论。
 * The review's results, used by the gate and the PR body. On resume (#49) runs is empty and the rest comes from the marker comment on the ticket.
 */
type Reviewed = {
  runs: sandcastle.SandboxRunResult[];
  revisions: string[];
  verdict: string | undefined;
  summary: string;
  browserTag: string | undefined;
  /**
   * 评审自己看截图给的逐条结论（review 的 `<browser-verdict>`），进 PR 正文 Browser check 一节；没给时 undefined（#83）。
   * The reviewer's own per-step verdict from the screenshots (the review's `<browser-verdict>`), goes into the PR body's Browser check section; undefined when not given (#83).
   */
  browserVerdict: string | undefined;
  /**
   * 恢复时从标记评论取回的验收说明；worktree 里的 `.pr-notes/验收说明.md` 还在时以文件为准。正常路径不设。
   * The acceptance notes recovered from the marker comment on resume; the worktree's `.pr-notes/验收说明.md` wins while it still exists. Unset on the normal path.
   */
  notes?: string;
  /**
   * 浏览器验收时（implement 结束）的 HEAD；没有 .browser-check/ 或取不到时不设。恢复路径没有它，按过期处理（#58）。
   * HEAD at the browser check (end of implement); unset without .browser-check/ or when unreadable. The resume path lacks it and is treated as stale (#58).
   */
  browserAt?: string;
  /**
   * verify（浏览器验收）最终有没有通过（ADR 0019，#775）：最后一轮 verifyFailures 为空才是 true，只有页面议题有值。
   * 会话没收尾（没输出 VERIFIED）时 RESULT.md 可能还是全 ✅，这个缺口 browser-gate 看不到，land 由
   * verifyBlocksMerge 并进浏览器验收的 block。随评审标记落盘；恢复路径从标记读回，老标记没有这个字段时为
   * undefined，页面议题按没通过挡（fail-closed，只写了 Browser check、diff 没命中 pagePaths 的议题 browserStale 也不成立）。
   * Whether verify (the browser check) finally passed (ADR 0019, #775): true only when the last round's verifyFailures
   * is empty; set for page tickets only. A session that never finished (no VERIFIED output) may still have left an
   * all-✅ RESULT.md — a gap browser-gate can't see — so land merges it into the browser-check block via
   * verifyBlocksMerge. It's persisted with the review marker; the resume path reads it back, and old markers without
   * the field give undefined, which holds page tickets as not passed (fail-closed: a ticket whose Browser check is in
   * the body but whose diff misses pagePaths isn't held by browserStale either).
   */
  verifyPassed?: boolean;
};

async function build(issue: Issue) {
  // 自家议题：开工前把关没有自己提交的旧分支，重置到最新 base（#414，根因与判断顺序见 ticket-branch.ts）；
  // 外部 PR 分支照旧只走 syncExternalBranch。
  // Our own ticket: guard the stale branch with no commits of its own before starting, resetting it to the latest
  // base (#414; root cause and check order in ticket-branch.ts); external PR branches keep going through syncExternalBranch only.
  if (isExternal(issue)) await syncExternalBranch(issue);
  else {
    // 接手（#404）：分支在别的机器上开的、本机没有时先从远端取回（不抛错，远端没有这个分支就忽略），
    // 否则建沙箱会从 base 新建本地分支，丢掉远端已有的提交，之后推送也被 lease 拒掉；取回后
    // resetStaleBranch 看到只剩有提交的远端分支、判 absent，库按远端跟踪 ref 建本地分支（ticket-branch.ts
    // 头注释）。恢复 merging 的同类取回见 resumeMerging。
    // Takeover (#404): when the branch was started on another machine and is missing locally, fetch it from the remote
    // first (no throwing; a branch absent remotely is ignored) — otherwise the sandbox creates the local branch from the
    // base, losing the remote's commits, and the later push gets rejected by the lease; after the fetch resetStaleBranch
    // sees only a commit-carrying remote branch and says absent, and the library builds the local branch off the
    // remote-tracking ref (ticket-branch.ts header). The merging-resume fetch does the same (resumeMerging).
    if (!trySh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${issue.branch}`]).ok) {
      await gitRemote(["fetch", REMOTE, issue.branch]);
    }
    // Spot 回收续跑（E4b，#516）：上次会话被回收前，ecs.ts 的 checkpoint 已把任务里的提交 fetch 进旁路 ref；
    // 开工前在这里只快进地提升进议题分支（沙箱已关、不会和 syncOut 互踩）。不能快进（分叉，比如第一个会话
    // syncOut 重放换了 SHA）就不覆盖，记警告，旁路 ref 已被 adoptCheckpoint 删掉、不会反复警告。
    // Spot-reclaim resume (E4b, #516): before the last session was reclaimed, ecs.ts's checkpoint had fetched the task's
    // commits into a sidecar ref; adopt them into the ticket branch fast-forward-only right before starting (the sandbox
    // is closed, so no clashing with syncOut). When it can't fast-forward (diverged, e.g. the first session's syncOut
    // replay changed the SHAs) the branch stays put with a warning — adoptCheckpoint already dropped the sidecar ref, so
    // the warning won't repeat.
    const adopted = adoptCheckpoint(issue.branch);
    if (adopted === "adopted")
      console.log(t(`  ↻ #${issue.id} 从回收前的 checkpoint 续跑`, `  ↻ #${issue.id} resumes from the pre-reclaim checkpoint`));
    else if (adopted === "diverged")
      console.warn(
        t(
          `  ⚠ #${issue.id} 的 checkpoint 不能快进到议题分支，未覆盖`,
          `  ⚠ #${issue.id}'s checkpoint cannot fast-forward onto the ticket branch; left it alone`,
        ),
      );
    // 目标分支是集成分支（#592、ADR 0016）时先保证它在远端存在：不存在就从 baseBranch 建出来推上去，日志写明。
    // ensureTargetBranch 的 git 失败不抛（created:false + warn），随后 resetStaleBranch / 建沙箱按不存在的 base
    // 失败、走原有失败路径（fail-closed）。之后 fetch 一次：push 会顺带更新本地跟踪 ref，但远端已存在而本地
    // 没有时要这次 fetch，resetStaleBranch 才量得到。
    // With an integration branch as the target (#592, ADR 0016), first make sure it exists on the remote: when missing
    // it is created from baseBranch and pushed, with a log line. ensureTargetBranch's git failures don't throw
    // (created:false + warn); the resetStaleBranch / sandbox creation afterwards fails on the missing base and takes
    // the existing failure path (fail-closed). One fetch after: the push updates the local tracking ref on its way, but
    // when it existed remotely and no local ref does, this fetch is what lets resetStaleBranch measure.
    if (issue.target !== BASE_BRANCH) {
      const ensured = ensureTargetBranch(issue.target, BASE_BRANCH, REMOTE);
      if (ensured.created)
        console.log(
          t(
            `  ↻ #${issue.id} 的目标分支 ${issue.target} 在远端不存在，已从 ${BASE_REF} 创建并推送`,
            `  ↻ #${issue.id}'s target branch ${issue.target} was missing on the remote; created it from ${BASE_REF} and pushed`,
          ),
        );
      else if (ensured.warn !== undefined)
        console.warn(
          t(
            `  ⚠ #${issue.id} 保证目标分支 ${issue.target} 存在失败，按不存在的 base 失败处理：`,
            `  ⚠ #${issue.id}: ensuring the target branch ${issue.target} exists failed; treating it as a missing base: `,
          ) + ensured.warn.slice(0, 300),
        );
      await gitRemoteOrThrow(["fetch", REMOTE, issue.target]);
    }
    if (resetStaleBranch(issue.branch, targetRef(issue), REMOTE) === "reset")
      console.log(
        t(
          `  ↻ #${issue.id} 的分支没有自己的提交，已重置到 ${targetRef(issue)}`,
          `  ↻ Branch of #${issue.id} had no commits of its own; reset to ${targetRef(issue)}`,
        ),
      );
  }
  const { env, tenants } = await testEnv(issue.id);
  // 单个议题总时长（S03，#206）：一次 build 尝试从建沙箱算起（撞限额等重置、临时错误重跑都是新的一次），到门槛跑完；落地在宿主机上做，不算。
  // 超时后 guardSandbox 让这个沙箱上的 run / exec 都以 RunTimeout 拒绝，finally 关沙箱停掉容器。
  // parent 是 cancel 的 controller（S10c，#280）：abort 后这个沙箱上的 run / exec 以 abort 的 reason 拒绝，start 的取消分支收尾。
  // Ticket total (S03, #206): one build attempt, counted from creating the sandbox (waiting out a limit or rerunning on a transient error starts a new one) to the end of the gate; landing happens on the host and isn't counted.
  // After the timeout guardSandbox makes every run / exec on this sandbox reject with a RunTimeout, and the finally closes the sandbox, stopping the container.
  // The parent is the cancel controller (S10c, #280): once aborted, run / exec on this sandbox reject with the abort's reason and start's cancel branch wraps up.
  const ticket = timeoutScope("ticket", TIMEOUTS.ticketS, `#${issue.id}`, cancels.get(issue.id)?.signal);
  // 建沙箱失败或超时也删本次的租户（下面的 finally 还没生效），retryTransient 重跑时不会越积越多。
  // A failed or timed-out sandbox creation drops this run's tenants too (the finally below isn't in effect yet), so retryTransient reruns don't pile them up.
  const sandbox = await createdOrDropTenants(issue.id, tenants, async () => {
    const creating = mainDeps.createSandbox({
      branch: issue.branch,
      baseBranch: targetRef(issue),
      // 建沙箱时带上议题号（#545）：ECS 任务打 sandpipe.issue 标签。 / The issue number rides the creation (#545): the ECS task gets the sandpipe.issue tag.
      sandbox: sandboxFor(env, issue.id),
      copyToWorktree,
      timeouts: GIT_SETUP_TIMEOUTS,
    });
    const guarded = guardSandbox(
      await raceSignal(creating, ticket.signal).catch((e: unknown) => {
        // 建沙箱就超时了：等它建好再关掉，不留容器。 / Timed out while creating the sandbox: close it once it exists so no container is left.
        void creating.then((s) => s.close()).catch(() => {});
        ticket.dispose();
        throw e;
      }),
      { stageS: TIMEOUTS.stageS, ticket: ticket.signal },
    );
    // git 准备命令的读配置竞争在里层 guardSandbox 外再原地重试（#852）：guardSandbox 在里层，每次重试有自己的阶段
    // 超时；议题已取消就不重试。 / The git-setup config-read race retries in place outside the inner guardSandbox (#852):
    // guardSandbox sits inside so every retry gets its own stage timeout; a cancelled ticket retries no more.
    // settled（#922 之二，#929）：run 的参数里带着包过的 agent，settledByAgent 据此查 tracker，已输出完成信号的
    // 会话在原地重试判定之前就原样抛出。没包过的 agent（review / verify 等）查不到 tracker，行为不变。
    // settled (#922 part 2, #929): run's arguments carry the wrapped agent, and settledByAgent looks its tracker up
    // from there, so a session that emitted the completion signal rethrows ahead of the in-place retry judgement.
    // Unwrapped agents (review / verify etc.) find no tracker and keep the old behaviour.
    return withGitSetupRetry(guarded, {
      stop: () => ticket.signal.aborted,
      settled: (e, args) => settledByAgent(e, args[0]?.agent),
    });
  });
  const usage: UsageRecord[] = [];
  // estimate 只给 implement 透传、handoff 原样透传（#782 / #778）：这个闭包 verify / review / revise 等阶段也走，
  // 按阶段过滤收进 models.ts 的 usageMeta 纯函数（#805，main.ts 顶层有副作用不能被测试 import）。
  // Estimate passes through for implement only, handoff as is (#782 / #778): this closure runs for verify / review /
  // revise etc. too, and the phase filter lives in models.ts's usageMeta pure function (#805; main.ts has top-level
  // side effects and can't be imported by tests).
  // meta.handoff（#778）由 implementAndReview 每次会话开工前的 writeHandoff 填（#807）。
  // meta.handoff (#778) is filled by writeHandoff before each of implementAndReview's sessions (#807).
  const run: RunAgent = (phase, name, fn, meta) => runAgent(phase, issue.id, name, usage, fn, usageMeta(phase, issue.estimate, meta));
  try {
    await prepareSandbox(sandbox, issue.id, "build", tenants);
    // 交付开始（S08a，#258）：读一次宿主机写的评论，交付标记（startDelivery）和评审恢复（resumeReviewed）共用，不多打一次接口。
    // 读失败时两边都当没有标记：照常开新交付、照常恢复判断，不挡 build。
    // Delivery start (S08a, #258): read the host's comments once, shared by the delivery marks (startDelivery) and
    // review resume (resumeReviewed), instead of a second API call. On failure both see no marks: a new delivery opens
    // and the resume check runs as usual; build is never blocked.
    const comments = attempt(() => hostBodies(forge.issueComments(issue.id)));
    const bodies = comments.ok ? comments.value : undefined;
    let delivery = await startDelivery(issue, sandbox, bodies, tenants.map((tn) => tn.name));
    // 交付一开始就落盘：implement 是最长的阶段，等到第一次切阶段才写的话，这段时间 sandpipe runs / status / cancel
    // 都看不到这次交付（cancel 拿不到交付 ID）。只记录（ADR 0009）。
    // Persist as soon as the delivery starts: implement is the longest phase, and waiting for the first phase switch
    // left sandpipe runs / status / cancel blind to this delivery for all of it (cancel had no delivery id). Recorded only (ADR 0009).
    saveDeliveryState(process.cwd(), delivery);
    // 阶段切换时更新本地交付状态：只记录，不参与任何门槛、评审或浏览器验收的判定（ADR 0009）。
    // Update the local delivery state on phase switches: recorded only, never part of any gate, review or browser-check decision (ADR 0009).
    const bumpDelivery = (patch: Partial<DeliveryState>) => {
      delivery = { ...delivery, ...patch };
      saveDeliveryState(process.cwd(), delivery);
    };
    // 交给 gateAndCollect 的交付状态钩子（S08c）：current 总读最新的（bump 会换掉整个对象），bump 原样转发。
    // The delivery-state hooks handed to gateAndCollect (S08c): current always reads the latest (bump swaps the whole object), and bump forwards as-is.
    const deliveryHooks = { current: () => delivery, bump: bumpDelivery };
    // 上次评审已通过、分支 HEAD 没变（#49）：跳过 implement / review，直接跑门槛。HEAD 变了就清掉状态正常重做。
    // The last review passed and the branch HEAD is unchanged (#49): skip implement / review and go straight to the gate. If HEAD moved, clear the state and redo normally.
    const resumed = issue.reviewed ? await resumeReviewed(issue, sandbox, bodies) : undefined;
    if (resumed) {
      bumpDelivery({ phase: "gate" });
      // 用量和预算从用量日志里补：这次进程里没有 implement / verify / review 的会话结果。
      // Usage and budget come from the usage log: this process has no implement / verify / review session results.
      const prior = readUsage(issue.id).filter((r) => r.phase === "implement" || r.phase === "verify" || r.phase === "review" || r.phase === "revise");
      usage.push(...prior);
      const implement: Sessions = { iterations: [], stdout: "", completionSignal: COMPLETE };
      const budget = {
        peak: Math.max(0, ...prior.map((r) => r.peak)),
        sessions: prior.filter((r) => r.phase === "implement" && !r.limited).length,
      };
      return { ...(await gateAndCollect(issue, sandbox, run, env, implement, resumed, usage, deliveryHooks)), budget };
    }
    const r = await implementAndReview(issue, sandbox, run, (phase) => bumpDelivery({ phase }));
    if (!r.done) return { done: false as const, implement: r.implement, usage, noChange: r.noChange };
    // 跑门槛之前落盘：门槛撞上临时错误、retryTransient 重跑 build 时也从门槛接着跑。
    // Persist before the gate: when the gate hits a transient error and retryTransient reruns build, it also continues from the gate.
    if (r.reviewed.verdict === "merge") {
      // 标记记宿主机 worktree 的 HEAD（#536）：隔离型沙箱的提交经上游 syncOut 用 format-patch 重放回宿主机，沙箱里的
      // SHA 和推到 PR 的对不上、重启恢复永远不命中。这里之前最后一次 sandbox.run 是 review / revise 会话，上游
      // withSandboxLifecycle 在每次 run 结束后对隔离沙箱调 syncOut，宿主机 worktree 已经是要推的提交，不必显式同步；
      // podman 挂载 worktree，宿主机 HEAD 等于沙箱 HEAD。
      // The marker records the host worktree's HEAD (#536): an isolated sandbox's commits are replayed to the host by
      // the upstream syncOut via format-patch, so the sandbox sha never matches the PR head and a resume would never
      // hit. The last sandbox.run before this point is the review / revise session, and the upstream
      // withSandboxLifecycle syncs out after every run, so the host worktree already holds the commits to push — no
      // explicit sync needed; podman bind-mounts the worktree, where host HEAD equals sandbox HEAD.
      const head = hostHead(sandbox.worktreePath);
      if (head) {
        const notes = readAcceptanceNotes(await outputsDir(sandbox));
        markReviewed(issue, { sha: head, summary: r.reviewed.summary, revisions: r.reviewed.revisions, browserTag: r.reviewed.browserTag, browserVerdict: r.reviewed.browserVerdict, verifyPassed: r.reviewed.verifyPassed, notes });
      }
      bumpDelivery(head ? { phase: "gate", headSha: head, reviewedSha: head } : { phase: "gate" });
    } else {
      bumpDelivery({ phase: "gate" });
    }
    // S08d 强制中断点「review」：评审刚结束（议题上已带 reviewed 标记）、门槛还没开；恢复路径（上面 resumed 分支）没有评审，不加。
    // The S08d forced crash point "review": the review just ended (the ticket already carries the reviewed mark) and the
    // gate hasn't started; the resume path (the resumed branch above) has no review, so it gets no crash point.
    crashIf("review");
    return { ...(await gateAndCollect(issue, sandbox, run, env, r.implement, r.reviewed, usage, deliveryHooks)), budget: undefined };
  } finally {
    ticket.dispose();
    await closeQuietly(issue.id, () => sandbox.close());
    await dropTestResources(issue.id, tenants);
  }
}

/**
 * 交付开始（S08a，#258，ADR 0009）：按议题上的交付标记和本地状态决定续用还是新开（deliveryDecision），新开时在议题上写开始标记，
 * 两路都落一份本地交付状态。判断不依赖本地状态：标记读不到按新开、本地状态对不上被忽略，照常跑、不挡 build。
 * Delivery start (S08a, #258, ADR 0009): continue or open anew per the ticket's delivery marks and the local state
 * (deliveryDecision); opening anew posts the start mark on the ticket, and both paths persist a local delivery state.
 * The decision never leans on the local state: unreadable marks mean a new delivery and a mismatched local state is
 * dropped — the run goes on, build is never blocked. `services` (S07c, ADR 0011) carries this attempt's tenant names
 * into the fresh state; recorded only.
 */
async function startDelivery(issue: Issue, sandbox: Sandbox, comments: readonly string[] | undefined, services: readonly string[]): Promise<DeliveryState> {
  // 与标记 / bumpDelivery 同一来源：宿主机 worktree 的 HEAD（#536），和本地状态里上次记的 headSha 可比。
  // The same source as the marker / bumpDelivery: the host worktree's HEAD (#536), comparable with the headSha last recorded in the local state.
  const head = hostHead(sandbox.worktreePath);
  const marks = comments === undefined ? null : parseDeliveries(comments);
  const local = readDeliveryState(process.cwd(), issue.id);
  const decision = deliveryDecision(marks, local, head);
  // 起步状态：base / head 都取开工时的沙箱 HEAD（续跑时它就是这条交付目前的 head），环境用 run 的指纹（S06a）。
  // The starting state: base / head both the sandbox HEAD at start (on a continue, that's the delivery's head so far), the environment from the run's fingerprint (S06a).
  const fresh = (id: string, n: number): DeliveryState => ({
    repo: process.cwd(),
    issue: issue.id,
    delivery: id,
    attempt: n,
    attempts: n,
    phase: "implement",
    phaseResult: "running",
    // 开工即占槽位（#1155 评审决定）：交付生下来就是 working，之后随门槛排队 / 等 CI 在原记录上改。
    // Working from birth (#1155 review decision): a delivery starts occupied, later transitions (gate queue / CI wait)
    // rewrite this field in place.
    slotState: "working",
    baseSha: head,
    headSha: head,
    // 锁文件哈希按本议题 worktree 算（整体验收 E2）：inspect 的环境行能看出锁文件变了。 / Lock hash from this ticket's worktree (acceptance E2): inspect's environment line shows a lockfile change.
    env: { ...runEnv, ...(lockfileHash(sandbox.worktreePath) ? { lockHash: lockfileHash(sandbox.worktreePath) } : {}) },
    // 本议题的租户名（S07c，ADR 0011）：只记录，由交付和尝试追溯到租户；没建租户（没声明服务）就不写这个键，状态文件和以前一样。
    // This ticket's tenant names (S07c, ADR 0011): recorded only, so the delivery and attempt trace back to the tenants; without
    // tenants (no services declared) the key isn't written and the state file stays exactly as before.
    ...(services.length > 0 ? { services: [...services] } : {}),
    // 目标分支（ADR 0016）：目标不是 base 时才写这个键（和 services 同一约定），报告与「已合并」日志用它显示合并去向。
    // The target branch (ADR 0016): written only when the target isn't base (same convention as services), for the
    // report and the "merged" log to show where the ticket lands.
    ...(issue.target !== BASE_BRANCH ? { targetBranch: issue.target } : {}),
    // 资源（S10a，#278）：控制进程租约的快照——沙箱 provider、租约标识（host:pid:启动时间）和此刻（现取的租约）的心跳，
    // 重连与回收用（S08a 起只记录，不参与任何判定）。
    // Resources (S10a, #278): a snapshot of the control-process lease — the sandbox provider, the lease identity
    // (host:pid:start time) and the heartbeat as of now (lease fetched fresh), for reconnect and reclaim (recorded
    // only since S08a, never part of any decision).
    resource: leaseResource(currentLease(), project.customSandbox ? "custom" : "podman"),
  });
  if (decision.kind === "new") {
    const id = newDeliveryId(issue.id, new Date());
    // 开始标记写不上只警告：业务进度以 forge 为准，但标记丢了最多让下次重启多开一次交付，不产生任何「已通过」结论。
    // A start mark that can't be posted only warns: business progress lives on the forge, and a lost mark at worst makes the next restart open one delivery too many — it never produces any "passed" conclusion.
    const noted = attempt(() => forge.commentIssue(issue.id, deliveryStartComment(id, M)));
    if (!noted.ok) {
      console.warn(t(`  ⚠ #${issue.id} 交付开始标记没写上（不影响本次运行）：`, `  ⚠ #${issue.id} couldn't post the delivery start mark (this run is unaffected): `) + noted.out.slice(0, 200));
    }
    return fresh(id, 1);
  }
  // 续用同一交付：本地状态丢过时尝试号从 1 数起（只影响记录）；阶段从 implement 重新记，随后的 bump 跟着实际进度走。
  // Continuing the same delivery: with the local state lost the attempt number restarts at 1 (a record only); the phase restarts at implement and the later bumps follow the real progress.
  // 已消费的 retry / resume 请求在本地状态里带 pending（S10d，#281）：认领它的尝试号（retry 已 +1、resume 不变），
  // 不看 headSha——取消后 worktree 多半被回收重建，HEAD 对不上时 deliveryDecision 会把 local 丢掉，这里单独认回来，
  // 免得尝试号回到 1、覆盖 `<交付>-1.json`；pr 一并保留，reviewedSha 只在 HEAD 没变时保留（变了就是上一次尝试的评审，不带进新尝试的证据），写回用 fresh 铺底自然去掉 pending。
  // A consumed retry / resume request carries pending in the local state (S10d, #281): claim its attempt number
  // (retry already +1, resume unchanged) regardless of headSha — after a cancel the worktree was most likely reclaimed
  // and rebuilt, a mismatched HEAD makes deliveryDecision drop the local state, and without this claim the attempt
  // number would fall back to 1 and overwrite `<delivery>-1.json`; pr carries over, reviewedSha only while HEAD is
  // unchanged (otherwise it's the previous attempt's review and stays out of the new attempt's evidence), and writing
  // back over a fresh base drops pending naturally.
  const claimed = local !== null && local.pending !== undefined && local.delivery === decision.id ? local : undefined;
  const n = claimed?.attempt ?? (decision.local?.attempts ?? 0) + 1;
  console.log(t(`  ↻ #${issue.id} 续用交付 ${decision.id}（第 ${n} 次尝试）`, `  ↻ #${issue.id} continuing delivery ${decision.id} (attempt ${n})`));
  return claimed !== undefined
    ? { ...fresh(decision.id, claimed.attempt), attempts: claimed.attempts, reviewedSha: claimed.reviewedSha === head ? claimed.reviewedSha : undefined, pr: claimed.pr }
    : { ...fresh(decision.id, n), reviewedSha: decision.local?.reviewedSha, pr: decision.local?.pr };
}

/**
 * 沙箱 worktree 的 HEAD；取不到时返回空串。标记 / 恢复比较不用它——那些走 {@link hostHead}（#536）。这里的 SHA
 * 只在沙箱内自洽地用：browserAt、fix 前后、rebase 前的 HEAD 都会拼进**在沙箱里执行**的 diff 命令，隔离型沙箱的
 * 宿主机 SHA 在沙箱仓库里不存在，换源会让那些 diff 必然失败。
 * The sandbox worktree's HEAD; an empty string when it can't be read. Not for the marker / resume comparison — those
 * go through {@link hostHead} (#536). The sha here is only ever used sandbox-internally: browserAt and the heads
 * around fix / rebase feed diff commands **executed in the sandbox**, and a host sha doesn't exist in the sandbox
 * repo under isolation, so switching the source would make those diffs fail outright.
 */
const sandboxHead = async (sandbox: Sandbox) =>
  (await sandbox.exec("git rev-parse HEAD").catch(() => undefined))?.stdout.trim() ?? "";

/**
 * 议题相对目标分支（#592，targetRef）改了哪些文件（git diff --name-only，相对仓库根）；取不到时返回 undefined。
 * range 传原始 ref，引号只由 diffNamesCommand 逐词加一次（#1235）：这里再 shellQuote 会叠两层、git 认不出 ref。
 * Files the ticket changed against its target branch (#592, targetRef) (git diff --name-only, relative to the repo root); undefined when it can't be read.
 * The range carries the raw ref; only diffNamesCommand quotes each word, once (#1235): quoting here too would stack two layers and git couldn't resolve the ref.
 */
const ticketDiffFiles = (sandbox: Sandbox, issue: Issue): Promise<string[] | undefined> => diffNames(sandbox, `${targetRef(issue)}...HEAD`);

/**
 * 沙箱里 `git diff --name-only <range>` 的文件列表；取不到时返回 undefined。命令由 diffNamesCommand 拼：range 按空格
 * 逐词、每个词恰好加一次引号（#1235），调用方拼进去的 ref（目标分支来自 `branch:` 标签）进不了 shell 语法。
 * The file list of `git diff --name-only <range>` in the sandbox; undefined when it can't be read. diffNamesCommand builds
 * the command: the range is split on spaces and each word quoted exactly once (#1235), keeping the refs callers splice in
 * (the target branch from the `branch:` label) out of shell syntax.
 */
const diffNames = async (sandbox: Sandbox, range: string): Promise<string[] | undefined> => {
  const diff = await sandbox.exec(diffNamesCommand(range)).catch(() => undefined);
  return diff?.exitCode === 0 ? diff.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : undefined;
};

/**
 * implement 会话开工前注入交接（#807，GLOSSARY「交接」）：取议题评论（失败当没有交接）→ 只留宿主机身份 /
 * 可信作者（pickHandoff；viewerLogin 失败只用 agentLogins）→ latestHandoff → 标记里的 head 等于沙箱当前 HEAD
 * 才有效。有效时把截断包裹后的交接 + 相对合并基点的 diff stat 写进沙箱工作区的 `.sandcastle-handoff.md`
 * （不入库：同一次写进 `info/exclude`，老项目没跑 onboard update 也不会被 implementer 的 `git add -A` 提交；
 * 追加幂等——bind-mount 时它是宿主机主仓库共享的文件）；无效或没有就 `rm -f`（第 1 次会话也要删：采用
 * checkpoint 后 worktree 里可能留着旧文件）。各步失败都不中断会话（当没有交接照旧）。返回是否用了交接，
 * runAgent 据此在用量记录里写 handoff: true。
 * Inject the handoff before an implement session starts (#807, GLOSSARY "交接"): read the ticket's comments
 * (failure = no handoff) → keep only the host identity / trusted authors (pickHandoff; viewerLogin failing falls
 * back to agentLogins alone) → latestHandoff → valid only when the marker's head equals the sandbox's current HEAD.
 * When valid, write the clamped, wrapped handoff plus the diff stat against the merge base into the sandbox
 * worktree's `.sandcastle-handoff.md` (kept out of the repo: info/exclude is written in the same step, so projects
 * that never ran onboard update won't see it committed by the implementer's `git add -A` either; the append is
 * idempotent — under bind-mount it's the host repo's shared file); otherwise `rm -f` (the first session deletes too:
 * after a checkpoint the worktree may still hold an old file). No step blocks the session on failure (treated as no
 * handoff, business as usual). Returns whether a handoff was used, which makes runAgent record handoff: true.
 */
async function writeHandoff(sandbox: Sandbox, issue: Issue): Promise<boolean> {
  const comments = attempt(() => forge.issueComments(issue.id));
  const viewer = attempt(() => forge.viewerLogin());
  const hostLogins = viewer.ok ? [viewer.value, ...agentLogins] : agentLogins;
  const head = await sandboxHead(sandbox);
  const picked = pickHandoff(comments.ok ? comments.value : undefined, head, { hostLogins, trusted: isTrustedAuthor });
  // 判成 used 时 head 必非空（空串是 stale），短 sha 就是沙箱 HEAD 的前 7 位。
  // When kind is used, head can't be empty (an empty one is stale), so the short sha is just the sandbox HEAD's first 7.
  if (picked.kind !== "used") {
    await sandbox.exec(`rm -f ${HANDOFF_FILE}`).catch(() => {});
    console.log(t(
      picked.kind === "stale" ? `  ⚠ #${issue.id} 上次交接已过时（HEAD 变了），按首次会话照旧` : `  · #${issue.id} 没有可用的交接，按首次会话照旧`,
      picked.kind === "stale" ? `  ⚠ #${issue.id} previous handoff is stale (HEAD moved on); starting fresh` : `  · #${issue.id} no usable handoff; starting fresh`,
    ));
    return false;
  }
  const stat = await sandbox.exec(`git diff --stat ${shellQuote(targetRef(issue))}...HEAD`).then((d) => (d.exitCode === 0 ? d.stdout : ""), () => "");
  const file = handoffFile(picked.text ?? "", stat);
  // 先 exclude 后写文件、&& 串成一条（handoffWriteCommand）。exec 遇非零退出码不 reject，要查 exitCode；
  // 失败（含 reject）就 rm -f 并按首次会话照旧，返回 false，用量不记 handoff: true（fail-closed）。
  // Exclude first, then the file, chained with && into one command (handoffWriteCommand). exec doesn't reject on a
  // non-zero exit code, so check exitCode; on failure (rejection included) rm -f and start fresh, returning false so
  // usage doesn't record handoff: true (fail-closed).
  const wrote = await sandbox.exec(handoffWriteCommand(file)).then((r) => r.exitCode === 0, () => false);
  if (!wrote) {
    await sandbox.exec(`rm -f ${HANDOFF_FILE}`).catch(() => {});
    console.log(t(`  ⚠ #${issue.id} 交接写入失败，按首次会话照旧`, `  ⚠ #${issue.id} failed to write the handoff; starting fresh`));
    return false;
  }
  console.log(t(`  ✓ #${issue.id} 用上次交接续做，已写入 ${HANDOFF_FILE}（head ${head.slice(0, 7)}）`, `  ✓ #${issue.id} continuing from the previous handoff, written to ${HANDOFF_FILE} (head ${head.slice(0, 7)})`));
  return true;
}

/**
 * 议题带 reviewed 时读议题上的标记评论，和 worktree 的 HEAD 比：一致返回评审结果；不一致或读不出来就清掉状态，返回 undefined 正常重做。
 * When the ticket is labelled reviewed, read its marker comment and compare with the worktree HEAD: return the review results when they match; otherwise clear the state and return undefined to redo normally.
 */
async function resumeReviewed(issue: Issue, sandbox: Sandbox, comments?: readonly string[]): Promise<Reviewed | undefined> {
  // 读评论或取 HEAD 失败时不清状态，这次照常重做：一次网络抖动不该让下次重启也没法恢复。
  // If reading comments or HEAD fails, keep the state and just redo this time: one network blip shouldn't stop the next restart from resuming too.
  // 只认宿主机写的标记（#189）：agent 身份或别人伪造的「评审已过」会让重启跳过评审。 / Only the host's markers count (#189): a "review passed" forged by the agent's identity or anyone else would skip review on restart.
  // 和写标记同一来源（#536）：读宿主机 worktree 的 HEAD——重启后沙箱经 syncIn 从宿主机同步进来，HEAD 就是宿主机 SHA。
  // The same source as writing the marker (#536): the host worktree's HEAD — after a restart the sandbox was synced in
  // from the host, so its HEAD is the host sha.
  const head = hostHead(sandbox.worktreePath);
  if (comments === undefined || !head) return undefined;
  const state = parseReviewed(comments);
  if (resumeDecision(state, head) === "resume" && state) {
    console.log(t(`  ↻ 接着上次：#${issue.id} 评审已过，直接跑门槛`, `  ↻ Resuming: #${issue.id} already passed review; going straight to the gate`));
    return { runs: [], revisions: state.revisions, verdict: "merge", summary: state.summary, browserTag: state.browserTag, browserVerdict: state.browserVerdict, verifyPassed: state.verifyPassed, notes: state.notes };
  }
  // 标记和 HEAD 对不上要清掉：先记一条 incomplete 事件（S09b，#274）——标记指的提交不在当前 HEAD 上，评审结论
  // 不能沿用；上面读不到评论 / HEAD 的 return undefined 不清标记，不写。
  // The marker not matching HEAD is about to be cleared: record one incomplete event first (S09b, #274) — the marker names
  // a commit that isn't the current HEAD, so the review verdict can't carry over; the return above (unreadable comments / HEAD) keeps the state and writes nothing.
  recordIssueFailure(undefined, { issue: issue.id, phase: "resume", class: "incomplete", reason: REASON.reviewedMismatch });
  clearReviewed(issue);
  return undefined;
}

/**
 * implement（多次会话，撞限额换档案）+ review / revise。没做完（没发 COMPLETE）或相对 main 没有文件改动时 done 为 false，后者 noChange 为 true。
 * implement (several sessions, switching profiles on limits) + review / revise. done is false when unfinished (no COMPLETE) or with no file changes against main; noChange is true for the latter.
 */
async function implementAndReview(issue: Issue, sandbox: Sandbox, run: RunAgent, note?: (phase: string) => void) {
  // 每次会话单独挑档案：撞了限额，下一次会话就换下一个档案接着做（交接靠 issue 上的进度评论）。
  // 上下文预算按这次会话的档案走 promptArgs（#826）；档案名照旧走环境变量 SANDCASTLE_PROFILE，不走 promptArgs。
  // Each session picks its own profile: after a limit, the next session continues with the next profile (handover via progress comments on the issue).
  // The context budget follows this session's profile through promptArgs (#826); the profile name still goes through the SANDCASTLE_PROFILE env var, not promptArgs.
  const implement: Sessions = { iterations: [], stdout: "" };
  for (let session = 1; session <= IMPLEMENT_MAX_ITERATIONS && implement.completionSignal === undefined; session++) {
    // 每次会话开工前注入交接（#807）：拿到有效交接写进工作区，用量据此记 handoff: true。
    // Inject the handoff before each session starts (#807): a valid one goes into the worktree and the usage record notes handoff: true.
    const handoff = await writeHandoff(sandbox, issue);
    // 每次会话一个完成信号 tracker（#922 之二，#929）：包过的 agent 把每行流输出喂给它。会话抛 exec 会话丢失 /
    // 看门狗强制结束、且 result 行里已经出现过完成信号时，agent 其实已经做完——合成一个带 completionSignal 的结果
    // 按正常结束往下走，不进 #863 的原地重试（withGitSetupRetry 的 settled）、不整段重跑；没有完成信号照旧抛出。
    // catch 在 runWithProfile 的 try 里，先于 models.ts 的限额判定；自定义 sandbox 不启用：isolated 后端抛错时提交
    // 可能还没同步回宿主机，不能合成成功（#922 的 decided）。
    // A completion-signal tracker per session (#922 part 2, #929): the wrapped agent feeds it every streamed line. When
    // the session throws a lost exec session / watchdog force-end and a result line already carried the signal, the
    // agent was actually done — synthesize a result carrying completionSignal and continue as a normal finish; no #863
    // in-place retry (withGitSetupRetry's settled), no full rerun. Without the signal the error rethrows as before.
    // The catch sits inside runWithProfile's try, ahead of models.ts's limit judgement; not enabled for a custom
    // sandbox: an isolated backend's error may precede syncing the commits back to the host (#922's decided).
    const tracker = completionTracker();
    const r = await run("implement", `implement-${issue.id}-${session}`, (agent, p) => sandbox.run({
      name: `implement-${issue.id}-${session}`,
      maxIterations: 1,
      idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
      completionSignal: [COMPLETE, NEEDS_DECISION],
      agent: trackAgent(agent, tracker),
      promptFile: PROMPTS.implement,
      promptArgs: {
        TASK_ID: issue.id,
        ISSUE_TITLE: issue.title,
        BRANCH: issue.branch,
        // 预算占位符（#826）：只有 implement 传，缺省档案渲染成 150k / 120k；提示词在启动时就渲染进临时目录，旧进程用自己那份。
        // Budget placeholders (#826): implement is the only phase passing them; a default profile renders as 150k / 120k. Prompts render into the temp dir at startup, so an old process keeps its own copy.
        BUDGET_TOTAL: budgetK(p.budget.total),
        BUDGET_SOFT: budgetK(p.budget.soft),
        // 项目经验规则（#1329）：每次开会话现读 lessons.md，root 传项目根，空文件时模板里这一段为空。
        // Project lessons (#1329): lessons.md is read fresh at each session; root is the project root, and an empty file leaves the section empty.
        LESSONS: lessonsPrompt(process.cwd()),
      },
    }), { handoff }).catch((e: unknown) => {
      if (project.customSandbox || !completedDespiteLoss(e, tracker.seen())) throw e;
      console.log(sessionCompleteLine(issue.id, completeReason(e)));
      return { iterations: [], stdout: "", commits: [], completionSignal: COMPLETE };
    });
    implement.iterations.push(...r.iterations);
    implement.stdout += r.stdout;
    implement.completionSignal = r.completionSignal;
  }
  // 有没有改动看分支本身，不看这次会话的输出（重新准备后父议题只剩已完成的部分，收尾时可能不再提交），且按相对合并基点的
  // 三点 diff 比：只有空提交时 isolated provider 同步回宿主机会丢掉它、本地会开一个空 PR（#377）；复用的分支落后
  // BASE_REF 时，两点 diff 会把 main 上新进的改动也算成这个议题的（#387）。
  // Whether anything changed is judged from the branch itself, not this session's output (after re-prep the parent may only have finished
  // parts left, and wrapping up may not commit), and via a three-dot diff against the merge base: with only empty commits the isolated
  // provider drops them when syncing back and local would open an empty PR (#377); when a reused branch lags BASE_REF, a two-dot diff
  // would count main's new changes as this ticket's (#387).
  const changed = await hasTicketChanges((c) => sandbox.exec(c), targetRef(issue));
  const outcome = implementOutcome(implement.completionSignal === COMPLETE, changed);
  if (outcome !== "done") {
    return { done: false as const, implement, noChange: outcome === "no-change" };
  }
  // 浏览器验收搬进 verify 会话（ADR 0019，#774）：页面议题（议题里有 Browser check，或 diff 命中 browser.pagePaths——取不到
  // diff 也算，fail-closed）在 review 之前起 verify 会话，做截图、RESULT.md 和 e2e 沉淀。verify 不通过（RESULT.md 有
  // ❌ / ⚠ / 「未验」项，或会话没输出 VERIFIED，#775）时把这些项当修改意见开 revise 会话，改完重跑 verify；最多
  // VERIFY_MAX 轮（与评审的 reviseMax 分开计数），用完仍不通过照常往下走，由 browser-gate 加 verify 的最终结论
  // （Reviewed.verifyPassed，RESULT.md 看不出「没收尾」时也要挡）留给人。
  // The browser check moved into a verify session (ADR 0019, #774): page tickets (a Browser check in the ticket, or the
  // diff hits browser.pagePaths — an unreadable diff counts too, fail-closed) get verify sessions before review for the
  // screenshots, RESULT.md and e2e. When verify fails (RESULT.md rows with ❌ / ⚠ / "unverified", or the session output no
  // VERIFIED, #775), those rows become the requested changes of a revise session and verify reruns afterwards; at most
  // VERIFY_MAX rounds (counted separately from the reviewer's reviseMax) — still failing after that, execution continues
  // as usual and browser-gate plus verify's final verdict (Reviewed.verifyPassed, which also holds the merge when
  // RESULT.md can't show the session never finished) leave it for a human.
  const diffFiles = await ticketDiffFiles(sandbox, issue);
  const pageTicket = isPageTicket({ hasBrowser: DOC.hasBrowser, browserCheck: issue.browserCheck, changed: diffFiles, pagePaths: project.browser.pagePaths });
  // 浏览器验收在 verify 里做：记下 verify 结束时的 HEAD，之后 revise / fix 改了页面就判截图过期（#58）。由编排器记，不靠 agent 写。
  // The browser check happens in verify: record HEAD when verify ends, so pages changed later by revise / fix mark the screenshots stale (#58). Recorded by the orchestrator, not the agent.
  let browserAt: string | undefined;
  // verify 的 revise 轮数（页面议题整个生命周期内只增不减，评审打回后重跑 verify 不重置）和会话序号（名字要唯一）。
  // The verify revise rounds (only ever incremented over the page ticket's lifetime; a verify rerun after a review send-back doesn't reset it) and the session counter (names must stay unique).
  let verifyRounds = 0;
  let verifyRuns = 0;
  // verify 的最终结论（#775 PR 验收 must-fix 1）：每轮 verify 后刷新，循环退出时就是最后一轮的结论。会话没收尾
  // （没输出 VERIFIED）时 RESULT.md 可能还是全 ✅，这个缺口 browser-gate 看不到，land 要靠它挡自动合并。
  // verify's final verdict (#775 PR acceptance must-fix 1): refreshed after each verify round, so on loop exit it is
  // the last round's. A session that never finished (no VERIFIED output) may still have left an all-✅ RESULT.md — a
  // gap browser-gate can't see — and land needs this to hold the auto-merge.
  let verifyPassed: boolean | undefined;
  // 每轮以一次 verify 结束：删旧 RESULT（verify 没写出新文件时不能拿上一轮的当通过；isolated 模式下 outputsDir 是
  // 取回的副本，得在沙箱里删）→ 跑 verify → 判失败项 → 还有失败且轮数没用完就开 revise 改产品代码，再回到开头。
  // Every round ends with a verify: drop the old RESULT (a verify that wrote no new file must not pass on the previous
  // round's; under isolation outputsDir is a fetched copy, so the delete happens in the sandbox) → run verify → collect the
  // failing rows → with failures left and rounds to spend, open a revise that fixes the product code, then back to the top.
  const verifyLoop = async () => {
    for (;;) {
      verifyRuns++;
      await sandbox.exec(`rm -f ${BROWSER_DIR}/RESULT.md`).catch(() => undefined);
      const r = await run("verify", `verify-${issue.id}-${verifyRuns}`, (agent) => sandbox.run({
        name: `verify-${issue.id}-${verifyRuns}`,
        maxIterations: 1,
        idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
        completionSignal: [VERIFIED],
        agent,
        promptFile: PROMPTS.verify,
        promptArgs: { TASK_ID: issue.id, ISSUE_TITLE: issue.title, BRANCH: issue.branch, BASE: targetRef(issue), LESSONS: lessonsPrompt(process.cwd()) },
      }));
      const outputs = await outputsDir(sandbox);
      let result: string | undefined;
      try {
        // 非 isolated 模式下 outputs 就在 worktree 里：RESULT.md 可能被换成了指向外部的符号链接，readFileSync 会
        // 跟着读出去，先 lstat 拒掉（按读不到算，fail-closed）。 / Outside isolation outputs is the worktree itself:
        // RESULT.md may have been swapped for a symlink pointing elsewhere, which readFileSync would follow; lstat
        // first and refuse (counts as unreadable, fail-closed).
        const resultFile = join(outputs, BROWSER_DIR, "RESULT.md");
        result = lstatSync(resultFile).isSymbolicLink() ? undefined : readFileSync(resultFile, "utf8");
      } catch {
        result = undefined; // 读不到 RESULT.md 按没完成算（fail-closed）。 / An unreadable RESULT.md counts as not finished (fail-closed).
      }
      browserAt = existsSync(join(outputs, BROWSER_DIR)) ? (await sandboxHead(sandbox)) || undefined : undefined;
      const failures = verifyFailures(result, r.completionSignal === VERIFIED);
      verifyPassed = failures.length === 0;
      // 验证不通过记一条失败观测（#1328）：失败行原样当样本，键按规范化文本归类；记录失败不影响 verify revise。
      // A verify failure records one observation (#1328): the failing rows are the sample as-is, the key classifies
      // by normalized text; a recording failure doesn't touch the verify revise.
      if (failures.length > 0) recordLessonSafe({ key: lessonKey("verify", failures.join("\n")), kind: "verify", sample: failures.join("\n"), issue: issue.id });
      if (failures.length === 0 || verifyRounds >= VERIFY_MAX) return;
      verifyRounds++;
      const name = `revise-${issue.id}-v${verifyRounds}`;
      await run("revise", name, (agent) => sandbox.run({
        name,
        maxIterations: 1,
        idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
        agent,
        prompt: project.texts.verifyRevisePrompt({
          issueId: issue.id, branch: issue.branch, title: issue.title, viewIssue: forge.viewIssueCommand(issue.id),
          items: failures.map((l) => `- ${l}`).join("\n"),
        }),
      }));
    }
  };
  if (pageTicket) {
    note?.("verify");
    await verifyLoop();
  }
  // 实现结束、进入评审：更新本地交付状态的阶段（S08a，只记录）。 / Implement done, review begins: update the local delivery state's phase (S08a, a record only).
  note?.("review");
  // S08d 强制中断点「implement」：实现刚结束、评审还没开。 / The S08d forced crash point "implement": implement just ended, the review hasn't started.
  crashIf("implement");

  // 会话结束后把 stdout 里的代拍板块代发成 issue 评论（#268 决定 1-a）：首轮和每次 revise 后的轮次都经过这里。
  // After the session, the decision blocks in stdout are proxy-posted as issue comments (#268 decision 1-a): the first round and every post-revise round go through here.
  const runReview = async (round: number) => {
    // 议题上下文在起会话前读（gatherTicketContext 现在是异步的，#925）：本议题正文读不到会在这里抛 transient，
    // 交给外层 retryTransient 重跑整个 build，评审不带着「读取失败」开跑。
    // The ticket context is read before the session starts (gatherTicketContext is now async, #925): an unreadable
    // body throws a transient error here, for the outer retryTransient to rerun the whole build — the review never
    // starts on a "read failed" context.
    const ticketCtx = await ticketContext(issue.id);
    const result = await run("review", `review-${issue.id}-${round}`, (agent) => sandbox.run({
      name: `review-${issue.id}-${round}`,
      maxIterations: 1,
      idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
      agent,
      promptFile: PROMPTS.review,
      promptArgs: { TASK_ID: issue.id, BRANCH: issue.branch, BASE: targetRef(issue), ROUND: round, REVISE_MAX, TICKET_CONTEXT: ticketCtx, LESSONS: lessonsPrompt(process.cwd()) },
    }));
    await postDecided(issue.id, result.stdout);
    return result;
  };
  // reviewer 给 revise：修改意见交给新的 implementer 会话，改完再审一次。
  // Reviewer says revise: the requested changes go to a new implementer session, then review again.
  const reviews = [await runReview(0)];
  const revisions: { items: string; run: sandcastle.SandboxRunResult }[] = [];
  while (revisions.length < REVISE_MAX && tagged(reviews.at(-1)!.stdout, "verdict") === "revise") {
    const items = tagged(reviews.at(-1)!.stdout, "revise") ?? "（reviewer 没有列出修改意见）";
    // 评审打回记一条失败观测（#1328）：revise 意见原样当样本（recordLesson 里先脱敏再截断），键按规范化文本归类。
    // A review send-back records one observation (#1328): the revise items are the sample as-is (redacted then
    // truncated inside recordLesson), the key classifies by normalized text.
    recordLessonSafe({ key: lessonKey("review", items), kind: "review", sample: items, issue: issue.id });
    const name = `revise-${issue.id}-${revisions.length + 1}`;
    // revise 前后各取一次沙箱 HEAD，算这次 revise 改了哪些文件：改到页面时下面要先重跑 verify（ADR 0019）。
    // Read the sandbox HEAD before and after the revise to get what it changed: with pages hit below, verify reruns first (ADR 0019).
    const before = await sandboxHead(sandbox);
    const revise = await run("revise", name, (agent) => sandbox.run({
      name,
      maxIterations: 1,
      idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
      agent,
      prompt: project.texts.revisePrompt({
        issueId: issue.id, branch: issue.branch, title: issue.title, viewIssue: forge.viewIssueCommand(issue.id), items,
      }),
    }));
    const after = await sandboxHead(sandbox);
    // 评审 revise 改到页面（HEAD 取不到也按改到了算，fail-closed）时先重跑 verify、更新 browserAt，再进下一轮评审：
    // 截图和 RESULT 对的是最终代码。没改到页面就不重跑；verifyRounds 不重置，两边的计数互不干扰。
    // When the review revise hit pages (an unreadable HEAD counts as a hit too, fail-closed), verify reruns first and
    // browserAt updates, then the next review round: the screenshots and RESULT must match the final code. No page hit,
    // no rerun; verifyRounds isn't reset — the two loops never reset each other's count.
    const changedByRevise = before && after ? await diffNames(sandbox, `${before} HEAD`) : undefined;
    if (pageTicket && revisePagesHit(changedByRevise, project.browser.pagePaths)) await verifyLoop();
    revisions.push({ items, run: revise });
    reviews.push(await runReview(revisions.length));
  }
  const review = reviews.at(-1)!;
  const reviewed: Reviewed = {
    runs: [...reviews, ...revisions.map((r) => r.run)],
    revisions: revisions.map((r) => r.items),
    verdict: tagged(review.stdout, "verdict"),
    summary: tagged(review.stdout, "review-summary") ?? M.noReviewSummary,
    browserTag: tagged(review.stdout, "browser-check"),
    browserVerdict: tagged(review.stdout, "browser-verdict"),
    browserAt,
    verifyPassed,
  };
  return { done: true as const, implement, reviewed };
}

/**
 * 起一次复审会话（fix / rebase 之后，#70、#71）：run 名 `re-review-<id>-<kind>`，提示词 prompts/re-review.md，返回会话和解析出的结论。
 * 复审前后 HEAD 不同或取不到时结论按不通过，不看复审输出（#72）。
 * Start one re-review session (after fix / rebase, #70, #71): run name `re-review-<id>-<kind>`, prompt prompts/re-review.md; returns the session and the parsed verdict.
 * If HEAD differs or is unreadable before / after, the verdict is a fail regardless of the re-review's output (#72).
 */
async function reReviewSession(issue: Issue, sandbox: Sandbox, run: RunAgent, kind: "fix" | "rebase", diffCmd: string) {
  const name = `re-review-${issue.id}-${kind}`;
  // 复审前后各取一次沙箱 HEAD：复审会话提交了改动或取不到 HEAD 就按不通过（#72）。只用 sandbox.exec，rebase 路径这时宿主机锁是放开的。
  // Read the sandbox HEAD before and after: if the re-review committed, or HEAD is unreadable, it fails (#72). sandbox.exec only, since on the rebase path the host lock is released here.
  const reBefore = await sandboxHead(sandbox);
  // 议题上下文在起会话前读（#925，理由同 runReview）：读不到抛 transient，交给外层 retryTransient。
  // The ticket context is read before the session starts (#925, same reason as runReview): an unreadable body throws
  // a transient error for the outer retryTransient.
  const ticketCtx = await ticketContext(issue.id);
  const reRun = await run("re-review", name, (agent) => sandbox.run({
    name,
    maxIterations: 1,
    idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
    agent,
    promptFile: PROMPTS["re-review"],
    promptArgs: { TASK_ID: issue.id, BRANCH: issue.branch, KIND: kind, DIFF_CMD: diffCmd, TICKET_CONTEXT: ticketCtx },
  }));
  const reAfter = await sandboxHead(sandbox);
  const parsed = reReviewVerdict(reRun.stdout, M);
  const verdict = reReviewWithHeads(parsed, reBefore, reAfter, M);
  if (verdict !== parsed) {
    console.warn(t(`  ⚠ #${issue.id} 复审会话提交了改动（或取不到 HEAD），按不通过处理`, `  ⚠ #${issue.id} the re-review session committed changes (or HEAD is unreadable); treated as not passing`));
  }
  return { run: reRun, verdict };
}

/**
 * 门槛（失败时给一次 fix 机会再跑）、改了哪些文件、浏览器验收和验收说明，拼成 land 要的结果。门槛不管 verdict 都跑。
 * fix 有新提交且门槛重跑通过时，再起一次 re-review 会话只看 fix 的提交（#70），结论进 reReview，不通过由 land 留 PR。
 * fix 前或 fix 后的 HEAD 取不到时不复审，fixHeadUnknown 为 true，由 land 留 PR（#73）。
 * The gate (with one fix chance and a rerun on failure), changed files, browser check and acceptance notes, assembled into the result land needs. The gate runs whatever the verdict.
 * When the fix committed and the gate rerun passed, a re-review session looks only at the fix's commits (#70); the verdict goes into reReview, and land leaves the PR open if it fails.
 * When the HEAD before or after the fix can't be read, no re-review runs; fixHeadUnknown is true and land leaves the PR open (#73).
 */
async function gateAndCollect(
  issue: Issue, sandbox: Sandbox, run: RunAgent, env: Record<string, string>, implement: Sessions, reviewed: Reviewed, usage: UsageRecord[],
  delivery?: { current: () => DeliveryState; bump: (patch: Partial<DeliveryState>) => void },
) {
  // 槽位状态随门槛排队 / 开跑写进交付状态快照（#1155 评审决定）：走 delivery.bump（与 phase 同一条闭包），
  // 别绕过闭包直接写盘——那会被下一次 bump 用旧内存值盖掉（丢更新）。delivery 不在（PR 验收等没有交付状态的调用方）就不标。
  // The slot state rides the gate's queueing / start into the delivery-state snapshot (#1155 review decision): through
  // delivery.bump (the same closure as phase), never a direct disk write — that would be clobbered by the next bump
  // writing the stale in-memory value back (a lost update). Without delivery (PR acceptance and other callers with no
  // delivery state) there's nothing to mark.
  const gate = () => runGate((c, o) => sandbox.exec(c, o), issue.id, env, "ticket", undefined,
    { hostDir: sandbox.worktreePath, ...(delivery ? { onSlot: (s: SlotState) => delivery.bump({ slotState: s }) } : {}) });
  // 门槛这次从发起到跑多久（失败事件的 durationMs，S09a #273）：排队在 runGate 内部，从外面分不开，所以含排队时间（GATE_TIME 那行才是纯跑动用时）。
  // How long from requesting this gate run to its end (the failure event's durationMs, S09a #273): queueing happens inside runGate and can't be split out here, so it's included (the GATE_TIME line is the pure run time).
  const gateStartedAt = Date.now();
  let gateResult = await gate();
  let fix: sandcastle.SandboxRunResult | undefined;
  let reReview: ReReview | undefined;
  let reReviewRun: sandcastle.SandboxRunResult | undefined;
  let fixHeadUnknown = false;
  if (gateResult.exitCode !== 0) {
    // 门槛失败记一条失败事件（S09a，#273；S09b 起走 recordIssueFailure）：只观测、不影响后面的 fix；走到这里基础设施
    // 故障已被 runGate 抛出去，门槛真失败固定归 code / 测试失败、证据取门槛输出第一条失败行（测试输出在 stdout，
    // 分类不能只看 stderr，#923）；退出码只附记，交付和产物从交付状态钩子取（恢复路径没有钩子就留空，不回读盘上的状态）。
    // The gate failure appends one failure event (S09a, #273; through recordIssueFailure since S09b): observation only, never
    // touching the fix below; infra failures were already thrown out of runGate by the time we get here, and a real gate
    // failure is fixed to code / test failure with the gate output's first failure line as evidence (test output lands on
    // stdout, so classification can't read stderr alone, #923); the exit code is merely recorded, and the delivery /
    // artifacts come from the state hook (absent on the resume path — the on-disk state isn't reread).
    recordIssueFailure(undefined, {
      issue: issue.id,
      phase: "gate",
      class: "code",
      reason: REASON.testFailure,
      evidence: gateFailureEvidence(gateResult.stdout, gateResult.stderr),
      exitCode: gateResult.exitCode,
      durationMs: Date.now() - gateStartedAt,
      state: delivery?.current() ?? null,
    });
    // 门槛失败再记一条失败观测（#1328）：样本取门槛输出的第一条失败行（取不到按空，recordLesson 会跳过认不出的），
    // 键取最后一条 `$ ` 行的失败步骤；与上面的事件各记各的，记录失败不影响后面的 fix。
    // A gate failure also records one observation (#1328): the sample is the gate output's first failure line ("" when
    // none — recordLesson skips the unclassifiable), the key comes from the last `$ ` line's failed step; it's a
    // separate record from the event above, and a recording failure doesn't touch the fix below.
    recordLessonSafe({ key: lessonKey("gate", gateResult.stdout), kind: "gate", sample: gateFailureEvidence(gateResult.stdout, gateResult.stderr) ?? "", issue: issue.id });
    // fix 前的 HEAD：fix 有没有新提交、复审看哪段 diff，都以它为起点。取不到就是空串，不复审也不自动合并（#73）。
    // The pre-fix HEAD: the start point for whether the fix committed and which diff the re-review sees. Empty when unreadable: no re-review and no auto-merge (#73).
    const before = await sandboxHead(sandbox);
    // 给 implementer 一次修的机会（新会话），再跑一次门槛。 / Give the implementer one chance to fix (new session), then run the gate again.
    fix = await run("fix", `fix-${issue.id}`, (agent) => sandbox.run({
      name: `fix-${issue.id}`,
      maxIterations: 1,
      idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
      agent,
      prompt: project.texts.fixPrompt({
        issueId: issue.id, branch: issue.branch, title: issue.title, viewIssue: forge.viewIssueCommand(issue.id),
        gateOutput: gateResult.stdout.slice(-4000), rerunMax: GATE_RERUN_MAX,
      }),
    }));
    gateResult = await gate();
    const after = await sandboxHead(sandbox);
    // reviewer 本来就没给 merge 时 land 反正留 PR，不白跑复审。 / When the reviewer didn't say merge, land leaves the PR anyway; skip the re-review.
    if (gateResult.exitCode === 0 && reviewed.verdict === "merge") {
      const need = needsReReview(before, after);
      if (need === "review") {
        ({ run: reReviewRun, verdict: reReview } = await reReviewSession(issue, sandbox, run, "fix", fixDiffCmd(before)));
      } else if (need === "unknown") {
        console.warn(t(`  ⚠ #${issue.id} 取不到 fix 前后的 HEAD，未复审，留 PR`, `  ⚠ #${issue.id} couldn't read HEAD before/after the fix; not re-reviewed, leaving the PR open`));
        fixHeadUnknown = true;
      }
    }
  }
  // 改了哪些文件（判断改没改页面、改没改受保护路径用）：在 review / 修改 / 修门槛之后取，算上所有提交。
  // 取不到时为 undefined：页面判断当空的，退回原有判断不挡合并；配了 protectedPaths 时 land 按命中处理（fail-closed）。
  // Which files changed (to judge page changes and protected paths): taken after review / revisions / gate fixes so every commit counts.
  // undefined if unreadable: the page judgement treats it as empty and falls back without blocking; with protectedPaths configured, land treats it as a hit (fail-closed).
  const changed = await ticketDiffFiles(sandbox, issue);
  // 有 .browser-check/ 时看验收之后（browserAt..HEAD）改没改页面；没记 browserAt（恢复路径）或取不到 diff 按过期（#58）。
  // revise / fix 在同一沙箱里只追加提交，两点 diff 就是验收之后的改动。
  // With .browser-check/, check whether pages changed since the check (browserAt..HEAD); no browserAt (resume path) or no diff counts as stale (#58).
  // revise / fix only append commits in the same sandbox, so the two-dot diff is exactly what changed since the check.
  let staleBrowser: string[] | "unknown" | undefined;
  // isolated 沙箱的产出先取回宿主机（S13，#216），下面的判断、收集和验收说明都读这一份。
  // An isolated sandbox's outputs are fetched to the host first (S13, #216); the check, collection and notes below read that copy.
  const outputs = await outputsDir(sandbox);
  if (existsSync(join(outputs, ".browser-check"))) {
    const since = reviewed.browserAt ? await diffNames(sandbox, `${reviewed.browserAt} HEAD`) : undefined;
    staleBrowser = browserStale(since, project.browser.pagePaths);
  }
  // 验收产物绑定 SHA（S08c，#260）：清单记 browserAt（验收时的 HEAD；恢复路径没有，留空）和交付状态里的
  // delivery / attempt / headSha / reviewedSha——reviewedSha 只在 build 里经 bumpDelivery 写进过本地状态，所以
  // 从这取、不重读文件。拿到清单后把路径和校验值追加进本地状态（只记录）。清单与本地状态都不改变过期判定。
  // Bind the browser-check output to SHAs (S08c, #260): the manifest records browserAt (HEAD at the check; empty on
  // the resume path) plus the delivery state's delivery / attempt / headSha / reviewedSha — reviewedSha only ever
  // reaches the local state through bumpDelivery in build, so read it here instead of the files. With the manifest in
  // hand its path and checksum append to the local state (a record only). Neither the manifest nor the local state
  // changes the staleness rules.
  const cur = delivery?.current();
  const browser = collectBrowserCheck(outputs, issue.id, cur === undefined ? {} : {
    delivery: cur.delivery,
    attempt: cur.attempt,
    headSha: cur.headSha,
    reviewedSha: cur.reviewedSha,
    browserAt: reviewed.browserAt,
  });
  if (browser?.manifest !== undefined && delivery !== undefined && cur !== undefined) {
    delivery.bump({ artifacts: [...(cur.artifacts ?? []), browser.manifest] });
  }
  // S08d 强制中断点「gate」：门槛和浏览器验收跑完、清单已写进本地状态之后；正常路径和恢复路径都经过这里。
  // The S08d forced crash point "gate": the gate and browser check finished and the manifest is in the local state;
  // both the normal and the resume path pass through here.
  crashIf("gate");
  return {
    done: true as const,
    implement,
    runs: [...reviewed.runs, fix, reReviewRun],
    revisions: reviewed.revisions,
    verdict: reviewed.verdict,
    summary: reviewed.summary,
    // failed 认具体失败的门槛项（#692）：必须用完整 stdout 算——output 只留末尾 3000 字，开头的 `$ vitest run` 这类命令行会被截掉。
    // failed picks the concrete failed gate item (#692): it must use the full stdout — output keeps only the last 3000 chars, which can cut off a `$ vitest run` style command line at the top.
    gate: {
      ok: gateResult.exitCode === 0,
      output: gateResult.stdout.slice(-3000),
      tier: gateTier(gateResult.stdout),
      failed: gateResult.exitCode === 0 ? [] : gateFailedItems(gateResult.stdout, M),
      // 最终那次门槛的「通过」只来自结果文件（#928 评审）：land 据此留 PR、不自动合并。
      // The final gate's "pass" came only from the result file (#928 review): land leaves the PR and skips auto-merge.
      unverifiedPass: gateResult.exitCode === 0 ? gateResult.unverifiedPass : undefined,
    },
    reReview,
    fixHeadUnknown,
    browser,
    browserTag: reviewed.browserTag,
    browserVerdict: reviewed.browserVerdict,
    browserStale: staleBrowser,
    verifyPassed: reviewed.verifyPassed,
    // 重试关掉沙箱后 worktree 里的验收说明没了：用评审标记里存的那份（恢复路径才有）。
    // After a retry closed the sandbox the worktree's notes are gone: use the copy stored with the reviewed marker (only the resume path has one).
    notes: readAcceptanceNotes(outputs) ?? reviewed.notes,
    changed,
    usage,
  };
}

// ---------------------------------------------------------------------------
// Rebase + retry merge（合并失败时）
// Rebase and retry the merge (when merging fails)
// ---------------------------------------------------------------------------

const REBASE_STATE = "test -d \"$(git rev-parse --git-path rebase-merge)\" || test -d \"$(git rev-parse --git-path rebase-apply)\"";

// 合并前的额外一致性检查（项目配置 integrity，比如数据库迁移链没分叉）：rebase 没有文本冲突也可能坏。
// 没配置时恒为通过。
// Extra consistency check before merging (project config integrity, e.g. the database migration chain didn't fork): a rebase without text conflicts can still break it.
// Always passes when not configured.
const integrityOk = (head: string) => (project.integrity ? project.integrity.command(head, BASE_REF) : "true");
const INTEGRITY_OK = integrityOk("HEAD");
const integrityBroken = () => project.integrity?.broken(BASE_REF) ?? M.integrityBroken;
const integrityName = project.integrity?.name ?? M.integrityName;

/**
 * 把分支 rebase 到最新的 origin/main：没冲突直接 rebase；有冲突开一次 agent 会话按
 * prompts/rebase.md 解决。merge 为 true 时重跑门槛，通过才 force-push 再合并；
 * 为 false 时只跑 typecheck 就 force-push 更新 PR（留给人审的 PR 不和 main 冲突，测试由人合并前决定是否补跑）。
 * merge 为 true 且 agent 解过冲突时，门槛通过后、push 前还要复审通过（#71，只看 rebase 前后的 range-diff）。
 * 任何一步不成都返回原因，由调用方留 PR。
 */
type HostGap = { release: () => void; reacquire: () => Promise<void> };

/**
 * rebase 补救 push 的依赖接线（#914，评审把 markRebaseFrom 抽成 merge-flow.ts 的 pushAfterRebaseMark，这里只
 * 接线）：PR 的读写走 forge（宿主机身份），push 走带 lease 的 pushWithLeaseOrThrow，文案走 M。
 * Wiring for the rebase rescue push (#914; the review extracts markRebaseFrom into pushAfterRebaseMark in
 * merge-flow.ts, this only wires it): PR reads/writes go through forge (the host identity), the push through the
 * leased pushWithLeaseOrThrow, copy through M.
 */
const rebasePushDeps = (branch: string): RebasePushDeps => ({
  viewPr: (ref) => forge.viewPr(ref),
  commentPr: (id, body) => forge.commentPr(id, body),
  // pushWithLeaseOrThrow 返回 push 输出，这一步用不上，丢掉。 / pushWithLeaseOrThrow returns the push output, unused here, dropped.
  push: async () => {
    await pushWithLeaseOrThrow(REMOTE, branch);
  },
  M,
});

/**
 * 调用方持有宿主机锁（withHost）。开沙箱、rebase、跑门槛这段放开锁（和 build 一样只动本议题的分支与 worktree；
 * 这个议题还在 running 里，它改的文件不会被新议题占用；议题没关，清理不会删它的 worktree），push 与合并前再拿回锁。
 * 放开期间别的议题可能先合进 main：这里的合并会失败，按原有路径留 PR。
 * The caller holds the host lock (withHost). Opening the sandbox, rebasing and running the gate happen with the lock released (like build, touching only this ticket's branch and worktree;
 * the ticket is still in running, so its files can't be claimed by new tickets; the ticket isn't closed, so cleanup won't remove its worktree); the lock is retaken before push and merge.
 * Meanwhile other tickets may merge into main first: then this merge fails and the PR is left open as usual.
 * 返回值比 MergeResult 多一个可选的 checks：只有 push 之后等检查没通过而留 PR 时带失败检查名（#1413），见函数末尾。
 * The return value adds one optional field to MergeResult, checks: carried only when the wait for checks after the push fails
 * and the PR is left (#1413), see the end of the function.
 */
async function rebaseAndMerge(issue: Issue, pr: string, host: HostGap, merge = true): Promise<MergeResult & { checks?: string[] }> {
  if (isExternal(issue)) return { ok: false, reason: M.rebaseExternal(issue.branch) };
  host.release();
  let opened: Awaited<ReturnType<typeof sandcastle.createSandbox>> | undefined;
  let tenants: Tenant[] = [];
  try {
    // 建租户挪到 release 之后、try 之内：不占宿主机锁（建租户只动共享容器，不动本议题的分支和 worktree），
    // 失败时 finally 照样把已建好的删掉（createTenants 自己还会逆序回滚）。
    // Tenant creation moves after release and inside the try: it holds no host lock (tenants touch only the shared
    // containers, not this ticket's branch or worktree), and on failure the finally still drops whatever got created
    // (createTenants rolls back in reverse order on its own).
    const { env, tenants: ts } = await testEnv(issue.id);
    tenants = ts;
    // rebase 没有自己的交付状态对象：把本次租户名追加进已有状态的 services（代拍板评论的选项 A），状态不存在时跳过。
    // The rebase has no delivery-state object of its own: append this run's tenant names to the existing state's services
    // (the decided comment's option A), skipping when there is no state.
    const local = readDeliveryState(process.cwd(), issue.id);
    if (local) saveDeliveryState(process.cwd(), { ...local, services: [...(local.services ?? []), ...tenants.map((tn) => tn.name)] });
    await gitRemoteOrThrow(["fetch", REMOTE, issue.target]);
    // 解冲突的 rebase 会话也受阶段时长限制（S03，#206）。建沙箱带议题号（#545），同 build 路径。
    // The conflict-resolving rebase session is bound by the stage limit too (S03, #206). The creation carries the issue number (#545), same as the build path.
    // git 准备命令的读配置竞争原地重试（#852）；议题已取消就不再原地重试（#863 补上 stop，同 build）。超时统一 30 秒（#863）。
    // The git-setup config-read race retries in place (#852); a cancelled ticket stops the in-place retries too (#863 adds stop, same as build). The timeout is a uniform 30s (#863).
    const sandbox = withGitSetupRetry(guardSandbox(await mainDeps.createSandbox({ branch: issue.branch, baseBranch: targetRef(issue), sandbox: sandboxFor(env, issue.id), copyToWorktree, timeouts: GIT_SETUP_TIMEOUTS }), { stageS: TIMEOUTS.stageS }), { stop: () => cancels.get(issue.id)?.signal.aborted === true });
    opened = sandbox;
    await prepareSandbox(sandbox, issue.id, "rebase", ts);
    const behind = await sandbox.exec(`git merge-base --is-ancestor ${shellQuote(targetRef(issue))} HEAD`);
    if (behind.exitCode === 0) {
      return { ok: false, reason: M.rebaseNotBehind(targetRef(issue)) };
    }

    // 探测走 mergeTreeProbe（#1235）：参数数组直接调 git，ref 名（来自 branch: 标签，任何人可打）不再拼进
    // `sh -c`；退出码 0/1 都读 stdout，`; true` 去掉。conflictFiles 只用于提示，failed 照旧按没有文本冲突处理
    // （真有冲突 rebase 自己会撞上，按 failed 放行走原路径）。
    // The probe goes through mergeTreeProbe (#1235): git runs from an argument array, the ref names (from the branch:
    // label anyone can set) are no longer concatenated into `sh -c`; stdout is read for both exit codes 0 and 1, the
    // `; true` is gone. conflictFiles is advisory only; failed keeps counting as no text conflict (a real conflict
    // trips the rebase itself, so failed still takes the original path).
    const probe = mergeTreeProbe(targetRef(issue), issue.branch);
    const conflictFiles = probe.status === "conflict" ? probe.files : [];
    // rebase 前的分支提交范围（旧 base..旧 HEAD）：agent 解冲突后复审用 range-diff 对比（#71）。
    // The branch's commit range before the rebase (old base..old HEAD): the re-review after agent conflict resolution compares against it with range-diff (#71).
    const oldHead = await sandboxHead(sandbox);
    const mergeBase = await sandbox.exec(`git merge-base ${shellQuote(targetRef(issue))} HEAD`).catch(() => undefined);
    const oldBase = mergeBase?.exitCode === 0 ? mergeBase.stdout.trim() : "";
    // rebase 前改了哪些文件：解冲突后只补报新出现的议题放行命中，rebase 前的已在 PR 里标过（#76）。只在议题有放行项时取。
    // Which files changed before the rebase: after conflict resolution only newly appearing ticket-allowed hits are reported, the earlier ones are already flagged in the PR (#76). Only read when the ticket has allowed entries.
    // 也用来判断解冲突有没有改到页面（#58）：配了 pagePaths 且有浏览器验收时取。
    // Also used to judge whether conflict resolution touched pages (#58): read when pagePaths is set and the browser check is configured.
    const allowProtected = issue.allowProtected ?? [];
    const checkPages = project.browser.pagePaths.length > 0 && DOC.hasBrowser;
    const changedBefore = (project.protectedPaths.length > 0 && allowProtected.length > 0) || checkPages ? await ticketDiffFiles(sandbox, issue) : undefined;
    const rebase = await sandbox.exec(`git rebase ${shellQuote(targetRef(issue))}`);
    const conflicted = rebase.exitCode !== 0;
    const chainBroken = !conflicted && (await sandbox.exec(INTEGRITY_OK)).exitCode !== 0;
    if (conflicted || chainBroken) {
      // 用量只进 usage.jsonl：这时 PR 已经开了。 / Usage only goes to usage.jsonl: the PR is already open at this point.
      await runAgent("rebase", issue.id, `rebase-${issue.id}`, [], (agent) => sandbox.run({
        name: `rebase-${issue.id}`,
        maxIterations: 1,
        idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
        agent,
        promptFile: PROMPTS.rebase,
        promptArgs: {
          TASK_ID: issue.id,
          BRANCH: issue.branch,
          BASE: targetRef(issue),
          SITUATION: conflicted
            ? `\`git rebase ${targetRef(issue)}\` 停在冲突上（rebase 进行中）。`
            : `rebase 没有冲突，但${integrityBroken()}，需要重新生成。`,
        },
      }));
      if ((await sandbox.exec(REBASE_STATE)).exitCode === 0) {
        await sandbox.exec("git rebase --abort");
        return { ok: false, reason: M.rebaseAgentFailed };
      }
      if ((await sandbox.exec(`git merge-base --is-ancestor ${shellQuote(targetRef(issue))} HEAD`)).exitCode !== 0) {
        return { ok: false, reason: M.rebaseStillBehind(targetRef(issue)) };
      }
      if ((await sandbox.exec(INTEGRITY_OK)).exitCode !== 0) {
        return { ok: false, reason: M.rebaseStillBroken(integrityBroken()) };
      }
    }

    // 留给人审的 PR（merge 为 false）只跑 typecheck、不重跑测试：人合并前看 PR 评论里的冲突文件，
    // 需要时再补跑门槛。省掉一遍完整测试，也不占完整门槛的队列。
    // PRs left for review (merge is false) only run typecheck, not tests: before merging, a human checks the conflicting files in the PR comment
    // and reruns the gate if needed. Saves a full test run and doesn't take a slot in the full gate queue.
    if (!merge) {
      // 配了清单时（S05d2，#254）typecheck 同样只拿 gate 阶段允许的凭据、经 exec 的 stdin 注入；这条命令本来就没有
      // envPrefix，plain 为空。配了清单时整条 typecheck 包进 sh -c（gatedShellCommand），否则 head 里的 exec 换掉 shell 后
      // `|| { tail …; exit 1; }` 不执行、复合命令 && 之后不跑。不配时命令与现在逐字相同、不传 stdin。
      // With the list configured (S05d2, #254) the typecheck likewise gets only the gate phase's allowed credentials,
      // over exec's stdin; this command never had an envPrefix, so plain is empty. With the list the whole typecheck is
      // wrapped in sh -c (gatedShellCommand); otherwise the head's exec replaces the shell and `|| { tail …; exit 1; }`
      // never runs, nor anything after && in a compound command. Without it the command is byte-for-byte today's and no
      // stdin is passed.
      const typecheck = `${project.gate.typecheck} > /tmp/rebase-typecheck.log 2>&1 || { tail -40 /tmp/rebase-typecheck.log; exit 1; }`;
      const cred = gateCredentialHead({});
      const tc = await sandbox.exec(gatedShellCommand(cred, typecheck), cred ? { stdin: cred.stdin } : undefined);
      if (tc.exitCode !== 0) {
        return { ok: false, reason: M.rebaseTypecheckFailed(tc.stdout.slice(-2000)) };
      }
      await host.reacquire();
      // push 前发 rebase-from 标记（#914）：发不出去就不 push，留 PR 给人（pushAfterRebaseMark 的 fail-closed）。
      // Post the rebase-from marker before the push (#914): if it can't be posted, don't push and leave the PR (pushAfterRebaseMark's fail-closed).
      const pushed = await pushAfterRebaseMark(rebasePushDeps(issue.branch), pr);
      if (!pushed.ok) return { ok: false, reason: pushed.reason };
      const files = conflictFiles.length ? M.list(conflictFiles.map((f) => `\`${f}\``)) : M.rebaseNoTextConflict(integrityName);
      const how = conflicted || chainBroken ? M.rebaseHowAgent : M.rebaseHowClean;
      console.log(t(`  ↻ #${issue.id} rebase 后 typecheck 通过，不重跑测试，留给人审`, `  ↻ #${issue.id} typecheck passed after the rebase; tests not rerun, left for review`));
      forge.commentPr(pr, M.rebasedTypecheckOnly(targetRef(issue), how, files));
      return { ok: true };
    }

    // rebase 后的门槛和开工时同一套选测试规则（分支相对新 main 的改动），不再因冲突强制完整测试（2026-11-24）。
    // The gate after a rebase uses the same test selection as at the start (the branch's changes against the new main), no longer forcing the full suite because of conflicts (2026-11-24).
    const gate = await runGate((c, o) => sandbox.exec(c, o), issue.id, env, "ticket", undefined, { hostDir: sandbox.worktreePath });
    if (gate.exitCode !== 0) {
      return { ok: false, reason: M.rebaseGateFailed(gate.stdout.slice(-2000)) };
    }
    // 门槛「通过」只来自结果文件（#928 评审）：文件可被门槛里的后台进程伪造，不 push、不合并，由调用方留 PR。
    // 「标记 → 不自动合并」的判定在 unverifiedHold 一处（landTicket 共用），锁进单测。
    // The gate's "pass" came only from the result file (#928 review): a background process in the gate can forge the file, so no push and no merge; the caller leaves the PR.
    // The "flag → no auto-merge" decision sits in unverifiedHold alone (shared with landTicket), locked by unit tests.
    const hold = unverifiedHold(gate, M);
    if (hold !== null) {
      return { ok: false, reason: hold };
    }

    // agent 解过冲突（或重做了完整性链）且门槛通过：push 前复审一次，只看 rebase 带来的变化（#71）。
    // 这时宿主机锁还放开着，复审只在沙箱里跑；不通过就不 push，远端分支保持原样，由调用方留 PR。
    // The agent resolved conflicts (or rebuilt the integrity chain) and the gate passed: re-review once before pushing, looking only at what the rebase changed (#71).
    // The host lock is still released here, so the re-review stays in the sandbox; on failure nothing is pushed, the remote branch stays as it was, and the caller leaves the PR open.
    // 配了受保护路径：agent 解冲突可能改到新文件，push 前在沙箱重取 diff 再查一次；取不到按命中处理（fail-closed）。
    // 不起 agent 的快速路径不查：diff 的文件集合没变，land 已查过（docs/adr/0003-protected-paths.md）。
    // With protected paths configured: resolving conflicts may touch new files, so re-read the diff in the sandbox and check again before pushing; an unreadable diff counts as a hit (fail-closed).
    // The fast path without an agent isn't checked: the set of changed files is unchanged and land already checked it (docs/adr/0003-protected-paths.md).
    // 议题放行的命中不挡，但 rebase 前没有的那些在 push 后补一条 PR 评论（#76）。
    // Ticket-allowed hits don't block, but the ones not there before the rebase get a PR comment after the push (#76).
    let allowedAfterRebase: string | undefined;
    let changedAfter: string[] | undefined;
    if ((conflicted || chainBroken) && project.protectedPaths.length > 0) {
      changedAfter = await ticketDiffFiles(sandbox, issue);
      const block = protectedBlock(changedAfter, project.protectedPaths, M, allowProtected);
      if (block) {
        console.log(t(`  ◐ #${issue.id} rebase 后受保护路径检查没通过，不 push`, `  ◐ #${issue.id} protected-path check failed after the rebase; not pushing`));
        return { ok: false, reason: block };
      }
      allowedAfterRebase = allowedSection(changedAfter, project.protectedPaths, allowProtected, M, changedBefore ?? []);
    }

    if (rebaseNeedsReReview({ conflicted, chainBroken, merge })) {
      const usage: UsageRecord[] = [];
      // 取不到 rebase 前的范围时 range-diff 没法对比：按不通过处理（fail-closed），不白起会话。
      // Without the pre-rebase range the range-diff can't compare: treat it as not passing (fail-closed) without starting a session.
      const verdict = oldBase && oldHead
        ? (await reReviewSession(issue, sandbox, (phase, name, fn) => runAgent(phase, issue.id, name, usage, fn), "rebase", rebaseDiffCmd(oldBase, oldHead, targetRef(issue)))).verdict
        : { pass: false, summary: M.reReviewNoRange };
      if (!verdict.pass) {
        console.log(t(`  ◐ #${issue.id} rebase 解冲突之后的复审没通过，不 push`, `  ◐ #${issue.id} re-review after resolving rebase conflicts failed; not pushing`));
        const table = usage.length ? `\n\n${usageTable(usage, M)}` : "";
        return { ok: false, reason: `${M.reasonReReview("rebase", verdict.summary)}${table}` };
      }
    }
    // agent 解冲突改到了页面：截图对应的不是 rebase 后的代码，不 push、留 PR（#58）。sha 全变了，只看冲突文件和新出现的文件。
    // 不依赖 .browser-check/：rebase 开的是新沙箱，里面没有它。干净 rebase（没起 agent）不查。
    // The agent's conflict resolution touched pages: the screenshots don't match the rebased code, so don't push and leave the PR (#58). Every sha changed, so only conflicting and newly appearing files count.
    // Doesn't rely on .browser-check/: the rebase opens a fresh sandbox without it. A clean rebase (no agent) isn't checked.
    if ((conflicted || chainBroken) && checkPages) {
      changedAfter ??= await ticketDiffFiles(sandbox, issue);
      const hits = rebasePageHits(conflictFiles, changedBefore, changedAfter, project.browser.pagePaths);
      if (hits === "unknown" || hits.length > 0) {
        console.log(t(`  ◐ #${issue.id} rebase 改了页面，截图已过期，不 push`, `  ◐ #${issue.id} the rebase changed pages, so the screenshots are out of date; not pushing`));
        return { ok: false, reason: M.reasonBrowserStaleAfterRebase(hits === "unknown" ? undefined : M.list(hits)) };
      }
    }

    await host.reacquire();
    // push 前发 rebase-from 标记（#914）：发不出去就不 push、留 PR（pushAfterRebaseMark 的 fail-closed），
    // mergeAfterPush 的打回重查和下一轮打回流程靠这条标记判新旧。
    // Post the rebase-from marker before the push (#914): if it can't be posted, don't push and leave the PR (pushAfterRebaseMark's fail-closed);
    // mergeAfterPush's send-back re-check and the next pass's send-back flow both read this marker for freshness.
    const pushed = await pushAfterRebaseMark(rebasePushDeps(issue.branch), pr);
    if (!pushed.ok) return { ok: false, reason: pushed.reason };
    // 评论发不出去不影响合并：放行项本来就不挡，只是少一条记录，打一行警告。
    // A failed comment doesn't affect the merge: allowed entries never block, it only loses a record; print a warning.
    if (allowedAfterRebase) {
      const r = attempt(() => forge.commentPr(pr, M.protectedAllowedAfterRebase(allowedAfterRebase!)));
      if (!r.ok) console.warn(t(`  ⚠ #${issue.id} rebase 后受保护路径的评论没发出去：${r.out}`, `  ⚠ #${issue.id}: couldn't post the post-rebase protected-path comment: ${r.out}`));
    }
    // 等检查前先关沙箱、清测试库：等的时候空位已让出，新开的议题不该和这个议题的资源同时占着。
    // Close the sandbox and drop test resources before waiting for checks: the slot is freed meanwhile, so a newly started ticket shouldn't overlap this ticket's resources.
    if (opened) {
      await closeQuietly(issue.id, () => opened!.close());
      await dropTestResources(issue.id, tenants);
      opened = undefined;
      tenants = [];
    }
    // 等检查、再重试合并（merge-flow.ts）。force-push 后检查没通过而留 PR 的，那条 rebase 阶段的事件带上失败的检查名（#1413）：
    // 这条路径自己建 mergeDeps，捕获不到 finishMerge 给 mergeWhenReady 包的那份 forge（withMergeEvents），所以在这里另包——
    // 每次进到这一步新建一份记录，untilAfterLimit 重跑也一样；merge-flow.ts 不改（ADR 0003），名字只附在返回值上，
    // 由 finishMerge 的 rebase 闭包随事件记下。只有「没合并且没被挡下」时最近一轮才有失败的检查（有 fail 的那一轮当场判定返回；
    // 被分支保护挡回时可能回去再等，#1426——挡回之后 required 模式先再读一轮看必需检查有没有结束，同样经过这层包装：有还在跑的
    // 就回去等、以回去等的那几轮为准，有失败而没有还在跑的不回去等、照旧按分支保护留 PR，这时带上那一轮读到的失败检查名）：
    // 超时、和目标分支冲突、held（main-broken / human-merge）、检查通过后合并重试用尽或被分支保护挡下（必需检查里没有失败的）
    // 都是空；失败描述命中 CI 额度的也靠 failedCheckNames 回空。
    // Wait for checks, then retry the merge (merge-flow.ts). When the checks fail after the force-push and the PR is left,
    // that rebase-phase event carries the failed check names (#1413): this path builds its own mergeDeps and cannot capture
    // the forge finishMerge wrapped for mergeWhenReady (withMergeEvents), so it wraps here instead — a fresh record each
    // time this step is reached, untilAfterLimit reruns included; merge-flow.ts is untouched (ADR 0003), the names ride
    // only on the return value, and finishMerge's rebase closure records them with the event. The latest round has failed
    // checks only when the PR was not merged and nothing held it (a round with a fail decides and returns at once; when
    // branch protection blocks the merge it may go back to waiting, #1426 — after a block the required mode first reads
    // one more round to see whether a required check is unfinished, through this wrapper as well: with one still running
    // it waits again and the resumed wait's rounds decide; with a failure and nothing running it doesn't wait and leaves
    // the PR as branch protection as before, then carrying that round's failed check names): a timeout, a conflict with
    // the base, a hold (main-broken / human-merge), and a leave after the checks passed — merge retries exhausted or
    // blocked by branch protection with no failed required check — all read empty; a failure whose description hits CI
    // billing is left empty by failedCheckNames too.
    const deps = mergeDeps(issue, pr, host);
    const rec = recordFailedChecks(deps.forge);
    const r = await mergeAfterPush(issue.id, pr, { ...deps, forge: rec.forge });
    if (!r.ok && !r.held && rec.failed().length > 0) return { ...r, checks: rec.failed() };
    return r;
  } finally {
    // 删租户和关沙箱分开：沙箱没建成（saveDeliveryState、fetch 或 createSandbox 抛错）时也要删本次租户，
    // 这时只删租户、不调 isolation.cleanup，和 build / fullGateAt 建沙箱失败时一致；等检查前已删过的 tenants 已清空，不重删。
    // Dropping tenants is separate from closing the sandbox: when the sandbox never opened (saveDeliveryState, fetch or
    // createSandbox threw) this run's tenants are still dropped, without calling isolation.cleanup, matching build /
    // fullGateAt when sandbox creation fails; tenants already dropped before waiting for checks were cleared, so no double drop.
    if (opened) {
      await closeQuietly(issue.id, () => opened!.close());
      await dropTestResources(issue.id, tenants);
    } else if (tenants.length > 0) {
      await dropTenantsQuietly(issue.id, tenants);
    }
    await host.reacquire();
  }
}

// ---------------------------------------------------------------------------
// 用量限额：等到重置后接着跑，不当成议题的失败
// Usage limits: wait for the reset and continue, not counted as a ticket failure
// ---------------------------------------------------------------------------

// 等限额、醒来重读 models.json 再重跑在 limit-wait.ts。 / Waiting on limits, rereading models.json on waking and rerunning live in limit-wait.ts.

/** 分支上已有提交时推到远端，免得只留在宿主机上。 / Push to the remote when the branch has commits, so they aren't only on the host. */
async function pushIfAhead(issue: Issue) {
  const ahead = trySh("git", ["rev-list", "--count", `${targetRef(issue)}..${issue.branch}`]);
  if (ahead.ok && Number(ahead.out) > 0) await pushBranch(issue);
}

// 认领（#370、ADR 0014）：范围重叠的两台机器同时看上同一个议题时，靠议题上的认领评论保证只有一台开工。
// 只在设了范围时启用（ADR 0014），没设范围时单人使用、行为不变。认领者不带 pid（claim.ts），
// 同一台机器同一个 clone 重启后还认得是自己的。过期时长 = 单个议题时长上限 + 30 分钟；持有方被 kill -9 后认领
// 过期，别的控制进程认领即接手（评论写明接手了谁并代发释放，#404）。
// Claims (#370, ADR 0014): when two machines with overlapping scopes go for the same ticket, a claim comment on it makes
// sure only one starts. Enabled only with a scope set (ADR 0014); a single user without a scope keeps the old behavior.
// The claimant carries no pid (claim.ts), so the same machine, same clone still recognises its own claim after a restart.
// TTL = the per-ticket cap + 30 minutes; after the holder is killed with kill -9 and the claim expires, another
// controller's claim takes the ticket over (a comment says whose claim and releases it on their behalf, #404).
const CLAIMANT = claimant(hostname(), resolve(process.cwd()));
const CLAIM_TTL_MS = claimTtlMs(TIMEOUTS.ticketS);
const claimed = new Set<string>();

/**
 * 开工前认领（#370、ADR 0014）：发认领评论后重读全部评论，最早一条有效认领是别人的就放弃这个议题、
 * 并按 ADR 0014 补发一条自己的释放（输了不释放会把坑占到 TTL 过期）。认领排在别人的过期认领后面时即接手
 * （#404）：评论写明接手了谁、何时认领，并代发对方的 release。没设范围时不认领；本进程已持有的直接放行；
 * 任一步出错都按放弃处理（fail-closed：取不到评论时不能放行开工），认领评论已发出的再尽力补发释放。quiet 压掉「已被认领」日志（恢复 merging 的循环每轮都跑）。
 * target 是评论发往、日志称呼的对象（缺省同 id）：PR 验收用 pr-<id> 当本进程的认领键、评论发到 PR 上（#723），
 * claimed 集合仍按 id 当键。peek（#739，只有 PR 验收传）在发认领评论之前先只读预检一次：别的进程持有未过期
 * 认领（taken）或评论读不了时直接返回 false、一条评论都不发（fail-closed），免得别的进程长期占着认领时本进程
 * 每轮都刷一对认领 / 释放评论；mine / free 照旧走原协议（不改 ADR 0014）。
 * Claim before starting (#370, ADR 0014): post the claim comment, re-read all comments, and give up on the ticket when the
 * earliest live claim is someone else's — posting a release of one's own per ADR 0014 (losing without releasing would squat
 * on the ticket until the TTL passes). Landing behind someone's expired claim means taking it over (#404): a comment names
 * whose claim it was, when it was posted, and releases it on their behalf. No claiming without a scope; tickets this process already holds pass straight through;
 * any step failing counts as giving up (fail-closed: unreadable comments must not admit work), with a best-effort release when the
 * claim comment was already posted. quiet silences the taken log
 * (the merging-resume loop runs every pass). target is where the comment goes and what the logs call it
 * (defaulting to id): PR acceptance claims with the in-process key pr-<id> while commenting on the PR itself (#723); the
 * claimed set stays keyed by id. peek (#739, passed only by PR acceptance) read-only pre-checks once before posting
 * the claim comment: another process holding a live claim (taken) or unreadable comments return false straight away
 * with no comment at all (fail-closed), so a PR whose claim another process holds long-term doesn't get a claim /
 * release comment pair from this process every pass; mine / free take the original protocol as usual (ADR 0014 unchanged).
 */
function claimTicket(id: string, quiet = false, target = id, peek = false): boolean {
  if (SCOPE === undefined) return true;
  if (claimed.has(id)) return true;
  // 预检（#739）：只读、在动任何评论之前——taken（别人持有未过期认领）和读不了评论都直接放弃，一条评论
  // 不发；mine / free 留给下面的原协议（发了重读、输了补发释放）。协议本身避不开的竞态（两进程同时判成
  // free 同时发认领）不受影响：输的一方仍按 ADR 0014 留下认领 + 释放一对。
  // Pre-check (#739): read-only, before touching any comment — taken (someone else's live claim) and unreadable
  // comments both give up straight away with no comment posted; mine / free are left to the original protocol below
  // (post, re-read, release on losing). The race the protocol itself can't avoid (two processes both reading free and
  // claiming at the same moment) is unaffected: the loser still leaves its claim + release pair per ADR 0014.
  if (peek) {
    const pre = attempt((): boolean => {
      const bodies = forge.issueComments(target).filter((c) => isTrustedAuthor(c.author)).map((c) => c.body);
      return claimDecision(bodies, CLAIMANT, Date.now(), CLAIM_TTL_MS).kind !== "taken";
    });
    if (!pre.ok || !pre.value) return false;
  }
  // 认领评论已发出、还没释放：之后任一步出错时要补发释放，否则议题上留着认领又没进 claimed，别人要等 TTL 过了才能做。
  // The claim comment is out and not yet released: if a later step fails, post a release, or the claim stays on the ticket
  // without being in claimed and others have to wait out the TTL.
  let posted = false;
  const r = attempt((): boolean => {
    forge.commentIssue(target, `${claimMarker(CLAIMANT, new Date().toISOString())}\n\n${M.claimed}`);
    posted = true;
    const bodies = forge.issueComments(target).filter((c) => isTrustedAuthor(c.author)).map((c) => c.body);
    const now = Date.now();
    const decision = claimDecision(bodies, CLAIMANT, now, CLAIM_TTL_MS);
    if (decision.kind === "taken") {
      if (!quiet) console.log(M.claimTaken(target, decision.by));
      forge.commentIssue(target, `${releaseMarker(CLAIMANT)}\n\n${M.released}`);
      posted = false;
      return false;
    }
    // 接手（#404）：本机的认领排在了别人的过期认领后面——评论写明接手了谁、何时认领，并代对方发 release
    // （这条过期认领从判定里消失，以后的认领者不会重复报接手；RELEASE_RE 只看 by=）。失败只警告：过期认领
    // 本来就不挡人，接手照常开工。
    // Takeover (#404): our claim landed behind someone's expired one — a comment says whose claim we took over and when
    // they posted it, plus a release on their behalf (the expired claim vanishes from the decision so later claimers don't
    // report the takeover again; RELEASE_RE only looks at by=). Failures only warn: an expired claim blocks nobody, so the
    // takeover proceeds either way.
    const over = takenOver(bodies, CLAIMANT, now, CLAIM_TTL_MS);
    if (over) {
      const c = attempt(() => forge.commentIssue(target, `${releaseMarker(over.by)}\n\n${M.claimTakenOver(over.by, over.at)}`));
      if (!c.ok) console.warn(t(`  ⚠ #${target} 接手评论没发出去：`, `  ⚠ #${target}: couldn't post the takeover comment: `) + c.out.slice(0, 200));
    }
    claimed.add(id);
    return true;
  });
  if (!r.ok) {
    console.warn(t(`  ⚠ #${target} 认领没发成，本轮跳过：`, `  ⚠ #${target}: couldn't post the claim; skipping this pass: `) + r.out.slice(0, 200));
    // 认领评论已发出时尽力补发释放（ADR 0014：放弃要发释放标记）；失败只警告，仍按放弃返回（fail-closed）。
    // When the claim comment is already out, try to post a release (ADR 0014: giving up posts a release); failures only warn,
    // and we still give up (fail-closed).
    if (posted) {
      const rel = attempt(() => forge.commentIssue(target, `${releaseMarker(CLAIMANT)}\n\n${M.released}`));
      if (!rel.ok) console.warn(t(`  ⚠ #${target} 释放认领的评论没发出去：`, `  ⚠ #${target}: couldn't post the claim-release comment: `) + rel.out.slice(0, 200));
    }
    return false;
  }
  return r.value;
}

/**
 * 结束时释放认领（#370、ADR 0014）：所有出口都要释放——实现结束（start 的 finally）、prep 结束（含拆议题、stuck、
 * 限额 / 认证 break 这些不开工的出口）。没设范围、或本进程没持有这个议题时什么都不做；议题已关闭就不发评论（人已收尾，
 * 留着只会打扰）；失败只警告，不影响议题本身的出口。target 是释放评论发往、日志称呼的对象（缺省同 id）：PR 验收
 * 持有的是 pr-<id> 键、评论发到 PR 上（#723）。
 * Release the claim on the way out (#370, ADR 0014): every exit releases — the implementation's end (start's finally) and
 * prep's end (including the split / stuck / limit / auth exits that never start work). Nothing happens without a scope or
 * when this process doesn't hold the ticket; a closed ticket gets no comment (a human already wrapped it up — a leftover
 * would only be noise); failures only warn and never disturb the ticket's own exit. target is where the release comment
 * goes and what the logs call it (defaulting to id): the acceptance path holds the in-process key pr-<id> and comments on
 * the PR itself (#723).
 */
function releaseTicket(id: string, target = id): void {
  if (SCOPE === undefined || !claimed.has(id)) return;
  claimed.delete(id);
  if (issueClosed(target)) return;
  const r = attempt(() => forge.commentIssue(target, `${releaseMarker(CLAIMANT)}\n\n${M.released}`));
  if (r.ok) console.log(t(`  ○ #${target} 已释放认领`, `  ○ #${target}: claim released`));
  else console.warn(t(`  ⚠ #${target} 释放认领的评论没发出去：`, `  ⚠ #${target}: couldn't post the claim-release comment: `) + r.out.slice(0, 200));
}

/**
 * issue 已关闭（人在运行中途合并了 PR、或手动关了议题）。查不到时当作没关；判断在 closed-this-run.ts 的
 * isClosedNow（只有 forge 明确返回 closed 才算，查询抛错也当没关，有测试）。
 * The issue is closed (a human merged the PR or closed the ticket mid-run). Treated as open when the lookup fails;
 * the judgement is closed-this-run.ts's isClosedNow (only an explicit closed from the forge counts, a throw counts
 * as open too, tested there).
 */
function issueClosed(id: string) {
  return isClosedNow(forge, id);
}

/**
 * 给 untilAfterLimit 的 deps.comment：全部档案撞限额时在议题上评论一次，并随之发一条 limited 通知（#133）。
 * 已关的议题不发；宿主机写的最后一条评论已经带 LIMITED_MARK 不发（#189）；失败只警告。
 * deps.comment for untilAfterLimit: comment once on the ticket when every profile hit its limit, and send one limited notification with it (#133).
 * Not on closed tickets, not when the host's last comment already has LIMITED_MARK (#189); failures only warn.
 */
function limitedComment(issueId: string) {
  return (limited: AllProfilesLimited) => {
    const r = attempt(() => {
      if (issueClosed(issueId)) return;
      // 看宿主机写的最后一条（#189） / Look at the last comment the host wrote (#189)
      if (hostBodies(forge.issueComments(issueId)).at(-1)?.includes(LIMITED_MARK)) return;
      forge.commentIssue(issueId, M.limitedWaiting(limited.phase, limited.profiles, new Date(limited.until).toLocaleString(), LIMITED_MARK));
      // 通知跟评论一起去重：只有评论真的发出去了才发，所以同一次等待只发一次、重启后不重复（#80）。
      // The notification deduplicates with the comment: sent only when the comment actually went out, so one per wait and none again after a restart (#80).
      void notifier({ event: "limited", issue: issueId, url: forge.issueUrl?.(issueId), reason: M.notifyLimited(limited.phase, limited.profiles, new Date(limited.until).toLocaleString()), profiles: [...limited.profiles] });
    });
    if (!r.ok) console.warn(t(`  ⚠ #${issueId} 限额等待的评论没发出去：${r.out}`, `  ⚠ #${issueId}: couldn't post the limit-wait comment: ${r.out}`));
  };
}

/**
 * Phase 3：一个议题的落地。在宿主机上做，用宿主机的 git / 平台凭据，沙箱没有写仓库的权限。
 * Phase 3: landing one ticket. Done on the host with the host's git / forge credentials; the sandbox has no write access to the repo.
 */
/**
 * 要留给人审的分支如果和最新的 origin/main 有文本冲突（或项目配置的一致性检查没过），走 rebaseAndMerge 但不合并。
 * 返回附在 leaveForHuman 说明后面的一句话（不需要 rebase 时为空串）和 skipEvent：rebase 失败的事件在这里记过了，
 * 调用方随后的 leaveForHuman 传 null，同一次失败只记一条（S09b，#274 的 decided 评论）。
 * If a branch to be left for review has text conflicts with the latest origin/main (or fails the project's integrity check), go through rebaseAndMerge without merging.
 * Returns the sentence appended to leaveForHuman's note (an empty string when no rebase was needed) plus skipEvent: a failed
 * rebase's event is recorded here, so the caller's following leaveForHuman passes null — one failure, one event (S09b, #274's decided comment).
 */
async function rebaseIfConflicting(issue: Issue, pr: string, host: HostGap): Promise<{ note: string; skipEvent: boolean }> {
  await gitRemoteOrThrow(["fetch", REMOTE, issue.target]);
  const clean = trySh("git", ["merge-tree", "--write-tree", "--name-only", targetRef(issue), issue.branch]).ok;
  const chainOk = trySh("sh", ["-c", integrityOk(issue.branch)]).ok;
  if (clean && chainOk) return { note: "", skipEvent: false };
  console.log(t(`  ↻ #${issue.id} 和最新的 ${targetRef(issue)} 冲突，rebase 后再留给人审`, `  ↻ #${issue.id} conflicts with the latest ${targetRef(issue)}; rebasing before leaving it for review`));
  const r = await untilAfterLimit(`rebase #${issue.id}`, () => rebaseAndMerge(issue, pr, host, false), undefined, { comment: limitedComment(issue.id) });
  if (r.ok) return { note: M.rebasedForHuman(targetRef(issue)), skipEvent: false };
  // rebase 失败（MergeResult 的 ok:false）记一条事件（S09b，#274）：类别按 mergeFailureClass 归（held → policy，
  // ADR 0007）；这个出口最终留 PR 给人、发 leftForHuman 通知，事件跟着带。
  // A failed rebase (MergeResult's ok:false) records one event (S09b, #274): the class comes from mergeFailureClass (held →
  // policy, ADR 0007); this exit ends in a PR left for a human with a leftForHuman notification, which the event carries.
  recordIssueFailure(r.reason, { issue: issue.id, phase: "rebase", class: mergeFailureClass(r), notify: "leftForHuman" });
  return { note: M.rebaseForHumanFailed(targetRef(issue), r.reason), skipEvent: true };
}

/**
 * 给 merge-flow.ts 组装依赖：模块级的 forge、配置、文案、空位与锁都从这里传进去。
 * Assemble the dependencies for merge-flow.ts: the module-level forge, config, messages, slots and lock are passed in here.
 */
const mergeDeps = (issue: Issue, pr: string, host: HostGap): MergeFlowDeps => ({
  forge,
  mergeMethod: project.mergeMethod,
  mergeRequires: project.mergeRequires,
  M,
  baseRef: targetRef(issue),
  // required 模式读分支保护的必需检查名单要裸分支名（#1425）：baseRef 是带 origin/ 的 targetRef，不能直接给它。
  // Reading branch protection's required-check list in the required mode takes the bare branch name (#1425): baseRef is targetRef with the origin/ prefix and can't be passed to it.
  baseBranch: issue.target,
  host,
  ciWaiting,
  signalSlotFreed,
  // 合并流程内的留 PR 出口默认记一条 merge 阶段事件（S09b，#274）；finishMerge 里 rebase 已记过事件的场合覆盖掉它。
  // The merge flow's leave-PR exit records a merge-phase event by default (S09b, #274); finishMerge overrides it where the rebase already recorded one.
  leaveForHuman: (reason) => leaveForHuman(issue, pr, reason, { phase: "merge" }),
  markMerging: (on) => markMerging(issue.id, on),
  // 合并前重读一次议题和 PR 的标签、再查 PR 上的打回信号（#641、#913）：带 labels.humanMerge 的议题或 PR，门槛、
  // 评审都过了也不自动合并，留 PR 给人；PR 上有可信作者晚于分支最新提交的 /sandcastle 打回或 Request changes
  // 也留 PR（等 CI 期间发的打回同样挡住），交给下一轮调度开头现有的打回流程处理。检查顺序：议题标签 → PR 标签 →
  // 打回信号。都用实时接口（ADR 0007 同款时机），不用排期时缓存的 issue.labels——实现或门槛进行到一半才补上的
  // 标签也生效；标签谁打的不查（这个标签只会让合并更严，ADR 0006 不适用），打回信号只认可信作者（ADR 0006，
  // sendBackHold 判）。读出错一律按有标签 / 有信号处理（fail-closed）。forge 没实现 prLabels（自定义 forge）时
  // 跳过 PR 标签检查，议题标签和打回信号的检查照常做（代拍板：读失败才算 fail-closed，没实现这个方法不算）。
  // 不调 markWaitingMain：不是在等 main 修好，等人合并。判定抽在 merge-flow.ts 的 humanMergeGate（#913 评审，
  // 闸门本身要有测试锁住），这里只接线；宿主机身份的读取和 hostLogins / fail-closed 判定在
  // humanMergeGateAsHost（#914 评审抽出）。
  // Re-read the labels on the ticket and the PR once before merging, then check the PR's send-back signals (#641,
  // #913): a ticket or PR carrying labels.humanMerge isn't auto-merged even after the gate and review pass; the PR
  // stays for a human. A /sandcastle comment or Request changes left by a trusted author after the branch's latest
  // commit (one left while CI runs included) also leaves the PR, for the existing send-back flow at the start of the
  // next pass. Order: the ticket's labels → the PR's → the send-backs. Everything uses the live interfaces (the same
  // timing as ADR 0007), not the labels cached at scheduling — a label added mid-implementation or mid-gate counts
  // too; whoever added a label isn't checked (it only makes merging stricter; ADR 0006 doesn't apply), while a
  // send-back only counts from a trusted author (ADR 0006, judged by sendBackHold). A read error always counts as
  // carrying the label / having a signal (fail-closed). When the forge doesn't implement prLabels (a custom forge)
  // the PR-label check is skipped and the ticket-label and send-back checks run as usual (a decided call: only a
  // failing read is fail-closed; a missing method isn't one). No markWaitingMain: it waits for a human, not for main
  // to be fixed. The judgment lives in merge-flow.ts's humanMergeGate (#913 review — the gate itself must be locked
  // by tests); this only wires it; the host-identity read plus the hostLogins / fail-closed decision live in
  // humanMergeGateAsHost (extracted by the #914 review).
  humanMergeHold: humanMergeGateAsHost({
    issueId: issue.id,
    label: LABEL.humanMerge,
    listIssues: () => forge.listOpenIssues([LABEL.humanMerge]),
    prLabels: forge.prLabels?.bind(forge, pr),
    viewPr: () => forge.viewPr(pr),
    command: REVISE_COMMAND,
    trusted: isTrustedAuthor,
  }, forge),
  // 合并前查开着的 main-broken 议题（ADR 0007）：列议题出错按有议题处理（fail-closed），由 merge-flow 留 PR。
  // 只算挡住这个议题目标分支的议题（mainBrokenHolding，#602、ADR 0016）：branch:A 的议题不挡别的分支的合并。
  // 被挡住（含 fail-closed）而留 PR 的议题打 sandcastle:waiting-main（#86），main 修好后自动恢复合并。
  // Look up the open main-broken tickets before merging (ADR 0007); a listing error counts as a hold (fail-closed) and merge-flow leaves the PR.
  // Only the tickets holding this ticket's target branch count (mainBrokenHolding, #602, ADR 0016): a branch:A ticket
  // doesn't hold merges onto other branches. A ticket held (including fail-closed) as a PR gets sandcastle:waiting-main
  // (#86) so merging resumes automatically once main is fixed.
  mainBrokenHold: () => {
    const r = attempt(() => forge.listOpenIssues([LABEL.mainBroken]));
    if (!r.ok) {
      markWaitingMain(issue.id);
      return { error: r.out };
    }
    const holding = mainBrokenHolding(r.value, issue.target, BASE_BRANCH);
    const n = mainBrokenBlocker(holding, issue.id);
    if (n !== undefined) markWaitingMain(issue.id);
    if (n === undefined) return undefined;
    // 文案的 branch 用挡住它的那个 main-broken 议题自己的分支（branch: 标签），不用 issue.target（#619）：
    // base 坏了的议题（没有 branch: 标签）也挡集成分支的议题，这时文案必须仍写 main；mainBrokenTarget 解析不出
    // （undefined，fail-closed 挡着）或等于 baseBranch 时不带 branch，文案逐字不变。
    // The branch for the copy comes from the holding main-broken ticket's own branch (its branch: label), not
    // issue.target (#619): a ticket for a broken base (no branch: label) holds integration-branch tickets too, and
    // then the copy must still say main. When mainBrokenTarget can't resolve it (undefined, holding fail-closed) or
    // it equals the baseBranch, no branch — the wording stays byte-identical.
    const holder = holding.find((i) => i.number === n);
    const broken = holder === undefined ? undefined : mainBrokenTarget(holder, BASE_BRANCH);
    return { blocker: n, branch: broken !== undefined ? checkBranchArg(broken) : undefined };
  },
});

let mergingLabelEnsured = false;
/**
 * 打 / 去 sandcastle:merging：第一次用时先建标签（老项目没有，和 flaky、main-broken 一样由脚本自己建）。出错只警告。
 * Add / remove sandcastle:merging: create the label on first use (older projects lack it; like flaky and main-broken the script creates it). Errors only warn.
 * 返回打 / 去标签是否成功（resumeWaitingMain 用它决定要不要去 pr-open）。
 * Returns whether the label change succeeded (resumeWaitingMain uses it to decide whether to remove pr-open).
 */
function markMerging(issueId: string, on: boolean): boolean {
  if (on && !mergingLabelEnsured) {
    mergingLabelEnsured = true;
    attempt(() => forge.ensureLabel(LABEL.merging, "bfdadc", M.mergingLabelDesc));
  }
  const r = attempt(() => (on ? forge.addLabel(issueId, LABEL.merging) : forge.removeLabel(issueId, LABEL.merging)));
  if (!r.ok && !issueClosed(issueId))
    console.warn(
      on
        ? t(`  ⚠ 给 #${issueId} 打 ${LABEL.merging} 失败（中断后重启会重新实现）：`, `  ⚠ Labelling #${issueId} ${LABEL.merging} failed (a restart after an interrupt would reimplement it): `) + r.out.slice(0, 200)
        : t(`  ⚠ 去掉 #${issueId} 的 ${LABEL.merging} 失败：`, `  ⚠ Removing ${LABEL.merging} from #${issueId} failed: `) + r.out.slice(0, 200),
    );
  return r.ok;
}

let waitingMainLabelEnsured = false;
/**
 * 这一轮恢复里又被 main-broken 挡住的议题（markWaitingMain 被调过就在，不管 addLabel 成没成功；#119）。
 * 放在模块级而不是 finishMerge 的 deps 里：rebase 那条路在 rebaseAndMerge 里自己另建一份 mergeDeps，捕获不到。
 * Tickets held again by main-broken during this resume (present once markWaitingMain was called, whether or not addLabel
 * succeeded; #119). Module-level rather than wrapped into finishMerge's deps: the rebase path builds its own mergeDeps
 * inside rebaseAndMerge, which a wrapper couldn't capture.
 */
const heldThisResume = new Set<string>();
/**
 * 被 main-broken 挡住（含列议题出错 fail-closed）留 PR 的议题打 sandcastle:waiting-main（#86）：第一次用时先建标签。
 * 每次被调用都先记进 heldThisResume（#119）：afterMainFix 恢复据此分辨这次是不是又被挡住，被挡时保留 waiting-main。
 * 出错只警告，不影响留 PR：标签没打上时 main 修好后不会自动恢复，要人手动合并。
 * Add sandcastle:waiting-main to a ticket held as a PR by a main-broken ticket, including the fail-closed listing error (#86); the label is created on first use.
 * Every call records the ticket in heldThisResume first (#119): the afterMainFix resume uses that to tell a fresh hold
 * apart and keeps waiting-main for it. Errors only warn and don't change leaving the PR: without the label there's no
 * automatic resume after main is fixed, so a human merges manually.
 */
function markWaitingMain(issueId: string) {
  heldThisResume.add(issueId);
  if (!waitingMainLabelEnsured) {
    waitingMainLabelEnsured = true;
    attempt(() => forge.ensureLabel(LABEL.waitingMain, "d4c5f9", M.waitingMainLabelDesc));
  }
  const r = attempt(() => forge.addLabel(issueId, LABEL.waitingMain));
  if (!r.ok && !issueClosed(issueId))
    console.warn(
      t(`  ⚠ 给 #${issueId} 打 ${LABEL.waitingMain} 失败（main 修好后不会自动恢复合并）：`, `  ⚠ Labelling #${issueId} ${LABEL.waitingMain} failed (no automatic resume after main is fixed): `) + r.out.slice(0, 200),
    );
}

let reviewedLabelEnsured = false;
/**
 * 记评审已过（#49）：先发带 sha 的标记评论（恢复要用），再打 sandcastle:reviewed；第一次用时先建标签。出错只警告。
 * Record a passed review (#49): post the marker comment with the sha first (needed to resume), then add sandcastle:reviewed; the label is created on first use. Errors only warn.
 */
function markReviewed(issue: Issue, state: ReviewedState) {
  if (!reviewedLabelEnsured) {
    reviewedLabelEnsured = true;
    attempt(() => forge.ensureLabel(LABEL.reviewed, "c2e0c6", M.reviewedLabelDesc));
  }
  const r = attempt(() => {
    forge.commentIssue(issue.id, reviewedComment(state.sha, state, M));
    forge.addLabel(issue.id, LABEL.reviewed);
  });
  if (r.ok) issue.reviewed = true;
  else if (!issueClosed(issue.id))
    console.warn(t(`  ⚠ 给 #${issue.id} 记评审已过失败（中断后重启会重新实现）：`, `  ⚠ Recording the passed review on #${issue.id} failed (a restart after an interrupt would reimplement it): `) + r.out.slice(0, 200));
}

/**
 * 去掉 sandcastle:reviewed（#49）。出错只警告：标签留着时，人打回后分支没变会跳过 implement，要手动去掉。
 * Remove sandcastle:reviewed (#49). Errors only warn: if the label stays, a send-back with an unchanged branch would skip implement, so it must be removed by hand.
 */
function clearReviewed(issue: Issue) {
  const r = attempt(() => forge.removeLabel(issue.id, LABEL.reviewed));
  if (r.ok) issue.reviewed = false;
  else if (!issueClosed(issue.id))
    console.warn(
      t(
        `  ⚠ 去掉 #${issue.id} 的 ${LABEL.reviewed} 失败（请手动去掉，否则打回后分支没变会跳过实现）：`,
        `  ⚠ Removing ${LABEL.reviewed} from #${issue.id} failed (remove it by hand, or a send-back with an unchanged branch would skip implementing): `,
      ) + r.out.slice(0, 200),
    );
}

/**
 * 交付结束（S08a，#258）：读议题上最后一条交付标记，有开始没结束才写结束标记（没有标记就跳过；已结束不再重复写，
 * 落地重试不会重复发评论），本地状态匹配同一交付且还没标 ended 时经 `endedLocal` 补成 ended（#851）——标记已结束
 * 而本地停在半路（重启前的 resume 路径没经过 land）也要补上，metrics 的 running 才不会一直留着这个议题。
 * 本地已是 ended 但结果是 interrupted（#1159 启动收尾标的）的记录同样补写：resumeMerging / resumeLand 接着做完
 * 后以最终结果为准，forge 记合并成功、本地却停在「中断」就错了。
 * 读不到评论、写不上标记都只跳过 / 警告：结束标记丢了最多让下次重启续用同一交付 ID，不产生任何「已通过」结论（ADR 0009）。
 * Delivery end (S08a, #258): reads the ticket's last delivery mark and posts the end mark only when it started and
 * hasn't ended (no marks → skip; an ended mark isn't reposted, so a landing retry never double-posts), patching the
 * local state to ended through `endedLocal` when it matches the same delivery and isn't ended yet (#851) — a mark
 * already ended with the local state stuck halfway (a resume path before the restart that never went through land)
 * is patched too, so the ticket leaves the running metrics. A local record already ended with phaseResult
 * interrupted (left by #1159's startup close-out) is patched as well: after resumeMerging / resumeLand finishes the
 * delivery, the final result wins — forge recording a merged PR while the local record stays "interrupted" would be
 * wrong. Unreadable comments or an unpostable mark just skip /
 * warn: a lost end mark at worst makes the next restart continue the same delivery id — it never produces any
 * "passed" conclusion (ADR 0009).
 */
function endDeliveryMark(issue: Issue, ok: boolean) {
  const comments = attempt(() => hostBodies(forge.issueComments(issue.id)));
  if (!comments.ok) return;
  const marks = parseDeliveries(comments.value);
  if (marks === null) return;
  const outcome: DeliveryOutcome = ok ? "ok" : "failed";
  if (!marks.ended) {
    const noted = attempt(() => forge.commentIssue(issue.id, deliveryEndComment(marks.id, outcome, M)));
    if (!noted.ok) {
      console.warn(t(`  ⚠ #${issue.id} 交付结束标记没写上（不影响本次落地）：`, `  ⚠ #${issue.id} couldn't post the delivery end mark (this landing is unaffected): `) + noted.out.slice(0, 200));
    }
  }
  // 本地状态在 finishMerge（merged 路径改写 pr）之后才读，别提前读。 / Read the local state after finishMerge (the merged path rewrites pr), never earlier.
  const local = readDeliveryState(process.cwd(), issue.id);
  const patched = endedLocal(marks, local, outcome);
  if (patched !== null) saveDeliveryState(process.cwd(), patched);
}

/**
 * 落地的外层包装（S08a，#258）：结束时在议题上写交付结束标记——ok = build 做完（outcome fulfilled 且 done）且落地走完任一出口
 * （自动合并、留 PR 给人都算，见议题里的 decided 评论），failed = build 抛错或落地中途抛错；本地状态同时标成 ended。
 * retryTransient 重试的是这层：第一次抛错写上 failed 后重试成功也不再改写（endDeliveryMark 见已结束就跳过），记录停在
 * failed——outcome 只是 forge 上的记录，不影响任何恢复判定。撞 forge 限流（#868）时不写 failed：交付还没结束，
 * 外层的 untilForgeQuota 等到额度后会从落地重跑，错误原样抛出。
 * The landing wrapper (S08a, #258): writes the delivery end mark on the ticket at the end — ok when build finished
 * (outcome fulfilled and done) and landing ran through any exit (auto-merge or a PR left for a human both count, per the
 * ticket's decided comment), failed when build threw or landing threw midway; the local state is marked ended too.
 * retryTransient retries this layer: after a first throw posts failed, a successful retry doesn't rewrite it
 * (endDeliveryMark skips an ended delivery), so the record stays failed — the outcome is a forge-side record only and
 * never affects any resume decision. A forge rate limit (#868) posts no failed mark: the delivery hasn't ended, and
 * untilForgeQuota outside reruns the landing once the quota recovers; the error rethrows as-is.
 */
async function land(issue: Issue, outcome: PromiseSettledResult<Awaited<ReturnType<typeof build>>>, host: HostGap) {
  try {
    await landTicket(issue, outcome, host);
  } catch (e) {
    // forge 限流不算交付失败（#868）：等额度恢复重跑，可能成功，不抢着写 failed。 / A forge rate limit isn't a delivery failure (#868): the rerun after the quota recovers may still succeed, so no failed mark yet.
    if (isForgeQuota(e)) throw e;
    endDeliveryMark(issue, false);
    throw e;
  }
  endDeliveryMark(issue, outcome.status === "fulfilled" && outcome.value.done !== false);
}

async function landTicket(issue: Issue, outcome: PromiseSettledResult<Awaited<ReturnType<typeof build>>>, host: HostGap) {
  // 不论成败先清掉 reviewed（#49）：门槛失败留 PR 后人可能用 /sandcastle 打回，议题重新进 build 时 sha 没变，不清会错误地跳过 implement。
  // Clear reviewed first whatever the outcome (#49): after a failed gate leaves a PR, a human may send it back with /sandcastle; the ticket re-enters build with the same sha and would wrongly skip implement.
  if (issue.reviewed) clearReviewed(issue);
  // 运行期间人已经合并了这个议题的 PR 或关了议题：不再 push、开 PR、打标签，本地分支留着备查。
  // A human already merged this ticket's PR or closed it during the run: no push, PR or labels; the local branch is kept for reference.
  if (issueClosed(issue.id)) {
    console.log(t(`  ⏭ #${issue.id} 已被关闭（运行期间有人合并了 PR 或关了议题），跳过落地`, `  ⏭ #${issue.id} was closed (someone merged the PR or closed it during the run); skipping landing`));
    // 议题确认已关（#519）：记进集合，forge 列表滞后时本轮之后的调度也不再选中它。
    // The ticket is confirmed closed (#519): note it, so later passes in this run don't pick it while the forge's listing lags.
    closedThisRun.note(issue.id);
    return;
  }
  if (outcome.status === "rejected") {
    // 终端和评论只要一行，堆栈写进本地日志（评论里的 node_modules 堆栈对人没用）。
    // One line for the terminal and the comment; the stack goes to a local log (a node_modules stack in a comment helps nobody).
    logErrorDetail(ERROR_LOG, `#${issue.id}`, outcome.reason, appendFileSync);
    // build 失败记一条失败事件（S09a，#273；S09b 起走 recordIssueFailure）：分类在 events.ts 的纯函数里；交付、尝试和
    // 产物从本地交付状态回读（这里拿不到 build 里的 delivery 变量），读不回就留空；阶段取 rejected 时所在的阶段，取不到写 land。
    // The build failure appends one failure event (S09a, #273; through recordIssueFailure since S09b): classification lives
    // in events.ts's pure function; the delivery, attempt and artifacts are read back from the local delivery state (build's
    // delivery variable isn't reachable here) and stay absent when unreadable; the phase is where it was when rejected, or "land" when unknown.
    const failedState = readDeliveryState(process.cwd(), issue.id);
    // once（#868）：markStuck 撞 forge 限流时 untilForgeQuota 会从头重跑到这里，同一条失败只记一次。 / once (#868): when markStuck hits a forge rate limit untilForgeQuota reruns back here; the same failure is recorded once.
    recordIssueFailure(outcome.reason, { issue: issue.id, phase: failedState?.phase ?? "land", state: failedState, once: true });
    // 时长超限（S03，#206）的 message 已写明级别、阶段和限额，errorLine 原样用。 / A time-limit hit's message (S03, #206) already names the level, stage and limit; errorLine uses it as is.
    const why = isAgentIdleTimeout(outcome.reason)
      ? t(`agent ${AGENT_IDLE_TIMEOUT_S} 秒没有输出（空闲超时；测试或构建确实要这么久就调大 agentIdleTimeoutS）`, `agent produced no output for ${AGENT_IDLE_TIMEOUT_S}s (idle timeout; raise agentIdleTimeoutS if tests or builds really take this long)`)
      : errorLine(outcome.reason);
    console.error(`  ✗ #${issue.id} ${t("失败：", "failed: ")}${why}${t(`（详情见 ${ERROR_LOG}）`, ` (details in ${ERROR_LOG})`)}`);
    // 门槛依赖的服务连不上（#54）：写明匹配到的那一行，不写成通用的沙箱错误。
    // 认证失效撞满 3 次（#142 打回后定的，见 onAuthCapped）也走这个 stuck 出口：AgentAuthError 只有到上限才会从 untilAuthRecovered 抛到这里。
    // A service the gate depends on is unreachable (#54): state the matched line rather than a generic sandbox error.
    // An auth failure that exhausted its 3 hits (decided after #142's review; see onAuthCapped) takes this stuck exit too: an AgentAuthError only reaches here from untilAuthRecovered at the cap.
    const envDown = gateEnvReason(outcome.reason);
    const authLine = agentAuthReason(outcome.reason);
    let stuckMessage: string;
    // 单个议题花费上限（#151）：runAgent 开会话之前抛的 BudgetExceeded 一路传到这里（本进程内创建，没跨沙箱，instanceof 认得出）。
    // Per-ticket spend cap (#151): a BudgetExceeded thrown by runAgent before a session starts reaches here unchanged (created inside this process, never crossing the sandbox, so instanceof works).
    if (outcome.reason instanceof BudgetExceeded) stuckMessage = M.ticketBudget(formatK(outcome.reason.used), formatK(outcome.reason.limit), LABEL.stuck);
    else if (isAgentIdleTimeout(outcome.reason)) stuckMessage = M.agentIdleTimeout(AGENT_IDLE_TIMEOUT_S, LABEL.stuck);
    else if (outcome.reason instanceof RunTimeout) stuckMessage = M.runTimeout(outcome.reason.message, LABEL.stuck);
    // 资源超限（S09c-1，#289）：message 就是 stderr 里那条 [sandpipe] 行，写明哪一项超限。 / A resource limit (S09c-1, #289): the message is that [sandpipe] stderr line naming which limit was hit.
    else if (outcome.reason instanceof ResourceLimitError) stuckMessage = M.resourceLimit(outcome.reason.message, LABEL.stuck);
    else if (authLine !== null) stuckMessage = M.authExhausted(authLine, LABEL.stuck);
    else if (envDown !== null) stuckMessage = M.gateEnvDown(envDown, LABEL.stuck);
    // 起沙箱时其他 worktree 被删除（竞态，#1221）：写明是竞态、已重试 3 次，不泛称沙箱出错。 / Another worktree was deleted while the sandbox was created (the race, #1221): name the race and the 3 reruns rather than a generic sandbox error.
    else if (worktreeRaceLine(outcome.reason) !== null) stuckMessage = M.worktreeRace(worktreeRaceLine(outcome.reason)!, LABEL.stuck);
    else if (PODMAN_TRANSIENT.test(String(outcome.reason))) stuckMessage = M.podmanDown(errorLine(outcome.reason));
    // 沙箱容器被外部停掉（整体验收 D4）：写明是容器没了，不只写 exit 137；retryTransient 已新建沙箱重跑过（#357），到这里是重跑用完。
    // The sandbox container was stopped outside (acceptance D4): say the container is gone rather than just exit 137; retryTransient already reran in fresh sandboxes (#357), so reaching here means the reruns ran out.
    // 测试服务容器没在运行（整体验收 D5）：写明哪个服务容器停了、要重启 run 才会重建。 / A test service container isn't running (acceptance D5): name it and say a new run recreates it.
    else if (serviceDownContainer(outcome.reason) !== null) stuckMessage = M.serviceDown(serviceDownContainer(outcome.reason)!, LABEL.stuck);
    else if (sandboxGoneLine(outcome.reason) !== null) stuckMessage = M.sandboxGone(sandboxGoneLine(outcome.reason)!, LABEL.stuck);
    else stuckMessage = M.sandboxError(errorLine(outcome.reason));
    // 事件已经在上面记过（一条失败一条），这里传 null。 / The event is already recorded above (one failure, one event); pass null here.
    markStuck(issue.id, stuckMessage, null);
    return;
  }
  const result = outcome.value;
  // 从评审已过的状态恢复时（#49），峰值和会话数取用量日志里 implement / review / revise 的记录。
  // When resuming from a passed review (#49), the peak and session count come from the implement / review / revise records in the usage log.
  const peak = result.done
    ? Math.max(result.budget?.peak ?? 0, peakContext(result.implement, ...result.runs))
    : peakContext(result.implement);
  const sessions = (result.done ? result.budget?.sessions : undefined) ?? result.implement.iterations.length;
  const budgetNote = M.budgetNote(Math.round(peak / 1000), CONTEXT_BUDGET / 1000, sessions);
  if (!result.done) {
    // implementer 判断必须由人拍板：推上已有的提交，直接交给人，不退回 prep。
    // The implementer judged that a human must decide: push the existing commits and hand it straight to a human, not back to prep.
    if (result.implement.completionSignal === NEEDS_DECISION) {
      const pushed = (await pushBranch(issue)).ok;
      attempt(() => forge.addLabel(issue.id, LABEL.readyForHuman));
      markStuck(issue.id, M.needsDecision(budgetNote, pushed ? M.pushedTo(issue.branch) : M.notPushed, LABEL.stuck), undefined, stuckAction({ kind: "decision", stuckLabel: LABEL.stuck }, M));
      console.log(t(`  ✋ #${issue.id} 要人拍板，打 ${LABEL.stuck}`, `  ✋ #${issue.id} needs a human decision; labelled ${LABEL.stuck}`));
      return;
    }
    // 做完了但相对 main 没有文件改动（#377）：不开 PR，写明原因交给人确认后关议题。顺序收在 lifecycle 的 landNoChange 里（#387）。
    // Finished but no file changes against main (#377): no PR; explain why and hand it to a human to confirm and close. The ordering lives in landNoChange in lifecycle (#387).
    if (result.noChange) {
      landNoChange(
        {
          addLabel: (l) => attempt(() => forge.addLabel(issue.id, l)),
          markStuck: (reason) => markStuck(issue.id, reason),
          log: (line) => console.log(line),
        },
        { issueId: issue.id, baseBranch: issue.target, reason: M.noChange(issue.target, budgetNote, LABEL.stuck), readyForHumanLabel: LABEL.readyForHuman },
      );
      return;
    }
    // 只认宿主机写的 REPREP_MARK（#189） / Only a REPREP_MARK written by the host counts (#189)
    const comments = hostBodies(forge.issueComments(issue.id)).join("\n");
    if (comments.includes(REPREP_MARK)) {
      markStuck(
        issue.id,
        M.reprepFailed(IMPLEMENT_MAX_ITERATIONS, budgetNote),
        undefined,
        sessionStuckAction(issue),
      );
      return;
    }
    // 外部 PR 不退回 prep（prep 会按 sandcastle/issue-n 拆议题）：推上已有的提交，交给人。
    // External PRs don't go back to prep (prep would split along sandcastle/issue-n): push the existing commits and hand it to a human.
    if (isExternal(issue)) {
      const pushed = (await pushBranch(issue)).ok;
      // 提交列表在 push 之后取（#670 指引）：push 失败时也照常列，通知里另有「没能推上去」的说明。
      // The commit list is taken after the push (this ticket's guide): a failed push still lists them; the
      // notification carries its own "couldn't push" note.
      const action = sessionStuckAction(issue);
      markStuck(issue.id, M.externalIncomplete(issue.branch, IMPLEMENT_MAX_ITERATIONS, budgetNote, pushed ? M.pushedHere : M.notPushed), undefined, action);
      return;
    }
    // 第一次没做完：分支推上去免得部分提交只留在宿主机，提交列表写进评论给 prep 看，退回 prep 重新准备。
    // First attempt unfinished: push the branch so partial commits aren't only on the host, list the commits in a comment for prep, and send it back to prep.
    const pushed = (await pushBranch(issue)).ok;
    const commitsOnBranch = branchCommits(issue);
    const commits = commitsOnBranch.length ? M.reprepCommits(issue.branch, commitsOnBranch.join("\n")) : M.reprepNoCommits;
    forge.removeLabel(issue.id, LABEL.prepped);
    forge.commentIssue(
      issue.id,
      `${REPREP_MARK}\n${M.reprep(IMPLEMENT_MAX_ITERATIONS, budgetNote, LABEL.stuck)}${commits}${pushed ? "" : M.reprepNotPushed}`,
    );
    console.log(t(`  ↺ #${issue.id} 没做完，退回 prep 重新准备`, `  ↺ #${issue.id} isn't finished; back to prep`));
    return;
  }

  const overBudget = peak > CONTEXT_BUDGET ? M.overBudget : "";
  const flaky = result.gate.output.includes("GATE_FLAKY");
  const tierName = result.gate.tier === "selected" ? project.gate.selectedDescription : M.tierFull;
  // 先 push 开 PR 才有 PR 号；新建议题放在后面，议题号用评论补到 PR 上。
  // Push and open the PR first to get its number; tickets are opened afterwards and their numbers added to the PR in a comment.
  const gateNote = !result.gate.ok
    ? M.gateFailed(result.gate.output)
    : flaky
      ? M.gateFlaky(tierName, result.gate.output)
      : M.gatePassed(tierName, result.gate.output.slice(-500));
  const revisionNote = result.revisions.length
    ? `${M.revisions(result.revisions.length)}${result.revisions
        .map((items, n) => `<details><summary>${M.revisionN(n + 1)}</summary>\n\n${items}\n\n</details>`)
        .join("\n\n")}`
    : "";
  const notesProblems = checkAcceptanceNotes(result.notes, M);
  // 改了页面：diff 命中 browser.pagePaths，或有 .browser-check/，或 review 说改了。 / Pages changed: the diff hits browser.pagePaths, or there's a .browser-check/, or the review says so.
  const pageChanged =
    pageFiles(result.changed ?? [], project.browser.pagePaths).length > 0 || result.browser !== undefined || pageChangedByReview(result.browserTag);
  // 改了页面但议题里没有 Browser check：PR 正文的 Browser check 一节写提示（没有 .browser-check/ 也写），另发一条评论。
  // Pages changed but the ticket has no Browser check: the PR body's Browser check section carries a notice (even without .browser-check/), plus a separate comment.
  const noTicketCheck = pageChanged && issue.browserCheck === false;
  const opened = await pushAndOpenPr(
    issue,
    {
      acceptance: acceptanceSection(issue.branch, result.notes, { pageChanged, pagePrep: project.acceptancePrep, m: M }),
      rest: restSections({
        review: `${result.summary}${revisionNote}`,
        browser: browserSection(result.browser, noTicketCheck, M, result.browserVerdict),
        // 议题的实现指引允许改的受保护路径命中：不挡合并，但在 PR 里标出来（#76）。 / Protected-path hits the ticket's guide allows: they don't block the merge but are flagged in the PR (#76).
        protected: allowedSection(result.changed, project.protectedPaths, issue.allowProtected ?? [], M),
        gate: gateNote,
        budget: `${budgetNote}${overBudget}`,
        usage: usageTable([...readUsage(issue.id, "prep"), ...result.usage], M),
      }),
    },
    result.browser?.shots ?? [],
  );
  // forge 上这个分支的 PR 已经合了（S08b，#259，议题里的代拍板评论）：push 没做、PR 没新建，直接按已合并跳过落地——
  // 不报告代拍板、不发 noTicketCheck / flaky 评论、不进合并流程，本地状态有就记成 merged，最后打 stuck 停下。issueClosed 管
  // 「议题被关」，这里管「PR 被合」：把已合并的 PR 号喂给 mergePr 只会失败、掉进 rebase 补救，最后错记成合并失败。
  // The branch's PR is already merged on the forge (S08b, #259, per the ticket's decided comment): no push happened and
  // no PR was filed, so skip landing as merged — no decision report, no noTicketCheck / flaky comments, no merge flow;
  // record merged into the local state when one exists, then mark stuck. issueClosed covers "ticket closed" while this covers
  // "PR merged": feeding a merged PR number to mergePr would only fail, drop into the rebase rescue and end up recorded
  // as a failed merge.
  if (opened.kind === "merged") {
    console.log(
      t(
        `  ⏭ #${issue.id} 分支 ${issue.branch} 上的 PR #${opened.id} 已合并，不再新建 PR，跳过落地`,
        `  ⏭ #${issue.id}: PR #${opened.id} on branch ${issue.branch} is already merged; not refiling a PR and skipping landing`,
      ),
    );
    // PR 已合并是和 finishMerge 同一的事实（#519）：记进集合，议题被重开、人又去掉 stuck 时也先别让本次运行再选它。
    // A merged PR is the same fact as finishMerge's (#519): note it, so a reopened ticket whose stuck a human removed
    // isn't picked again by this run either.
    closedThisRun.note(issue.id);
    const local = readDeliveryState(process.cwd(), issue.id);
    if (local) saveDeliveryState(process.cwd(), { ...local, pr: { id: opened.id, state: "merged" } });
    // 议题还开着、分支上的 PR 却已合并（议题被重开，或 PR 合进了别的分支没关议题）：打 stuck 停下等人，免得 plan() 下一轮
    // 再选中它、重跑 implement 又撞上 merged 空转（PR #269 审查的需要人判断，维护者选 fail-closed）。
    // The ticket is still open though the branch's PR is merged (ticket reopened, or the PR merged elsewhere without closing
    // it): mark stuck and wait for a human, so plan() doesn't pick it again next round, rerun implement and hit merged in a
    // loop (PR #269 review's human-judgement item; the maintainer chose fail-closed).
    attempt(() =>
      markStuck(
        issue.id,
        t(
          `分支 ${issue.branch} 上的 PR #${opened.id} 已合并，但议题仍开着；确认改动已落地就关议题，要重做就换分支或删掉旧分支后去掉 ${LABEL.stuck}`,
          `PR #${opened.id} on branch ${issue.branch} is merged but the ticket is still open; close it if the change landed, or to redo it use a new branch or delete the old one, then remove ${LABEL.stuck}`,
        ),
      ),
    );
    return;
  }
  const pr = opened.id;
  // 外部副作用（S08a 只记录，S08b 起和 forge 对账）：沿用的 PR 号写进本地交付状态；create 的号在 pushAndOpenPr 里建好就写了。
  // External side effect (recorded only in S08a, reconciled with the forge from S08b on): the reused PR number goes into
  // the local delivery state; the created one was written by pushAndOpenPr the moment it existed.
  if (opened.kind === "reuse") {
    const local = readDeliveryState(process.cwd(), issue.id);
    if (local) saveDeliveryState(process.cwd(), { ...local, pr: { id: pr, state: "open" } });
  }
  // 下面三种评论按隐藏标记去重（#868）：撞 forge 限流后从头重跑 land，已经发过的不再发。
  // The three comments below are deduplicated by hidden markers (#868): when land reruns from the top after a forge rate limit, ones already posted aren't posted again.
  const once = landOnceFor(issue.id, pr);
  reportDecisions(issue.id, pr, once);
  if (noTicketCheck) postLandOnce({ bodies: once.bodies, done: landPostedMarks, post: (body) => attempt(() => forge.commentPr(pr, body)).ok }, "noTicketCheck", once.delivery, M.browserNoTicketCheck);
  // flaky 整段（新建议题 / 评论老议题 / PR 评论）发过一次就跳过。 / The whole flaky block (filing / commenting tickets / the PR comment) is skipped once done.
  if (flaky && result.gate.ok && !landPosted(once.bodies, landPostedMarks, "flaky", once.delivery)) {
    // 开 flaky 议题 / 评论老议题时 gh 出错不让整个落地失败（议题会被打成 stuck）：打一行提示，跳过 PR 评论，继续合并。
    // A gh error while filing / commenting on flaky tickets must not fail the whole landing (the ticket would go stuck): print a line, skip the PR comment, keep merging.
    const reported = attempt(() => reportFlaky(issue.id, pr, result.gate.output));
    if (!reported.ok) {
      const first = reported.out.trim().split("\n")[0] ?? "";
      console.log(t(`  ⚠ #${issue.id} 门槛有偶发失败，开 flaky 议题失败：${first}`, `  ⚠ #${issue.id} gate had flaky failures; filing the flaky ticket failed: ${first}`));
    } else {
      const { tickets, deferred } = reported.value;
      const ticketsLine = flakyTicketsLine(issue.id, tickets);
      if (ticketsLine) console.log(ticketsLine);
      const notes = [
        ...(tickets.length ? [M.flakyTicketsOpened(M.list(tickets))] : []),
        ...(deferred.length ? [M.flakyDeferred(M.list(deferred.map((f) => `\`${f}\``)))] : []),
      ];
      // 没有要写进 PR 的说明时只记进集合（本进程内不再重跑 reportFlaky）。 / With nothing to tell the PR, only record it in the set (no rerun of reportFlaky in this process).
      // PR 评论的发送包进 attempt（#880）：撞限流等失败只打警告、不让整个落地失败，且不管成败都记下 land-once 标记——
      // postLandOnce 只在 post 返回 true 时记，不记的话限流恢复后 land 重跑会再跑一遍 reportFlaky，重复新建议题 / 评论老议题，
      // 比丢一条 PR 说明更糟（decided 评论）。只包这一处，别的评论调用不动。main.ts 有顶层副作用不能直接测
      // （closed-this-run.ts 头注释同款），这条行为没有单测。
      // The PR comment's send is wrapped in attempt (#880): a rate limit and other failures only warn and don't fail the
      // landing, and the land-once mark is recorded on failure just as on success — postLandOnce only records when post
      // returns true, so without it a land rerun after quota recovers would run reportFlaky again, re-filing /
      // re-commenting tickets, worse than losing one PR note (decided comment). Only this spot is wrapped, other comment
      // calls untouched. main.ts has top-level side effects and can't be tested directly (same as closed-this-run.ts's
      // header), so this behavior has no unit test.
      if (notes.length) {
        let postOut: string | undefined;
        const posted = postLandOnce(
          {
            bodies: once.bodies,
            done: landPostedMarks,
            post: (body) => {
              const sent = attempt(() => forge.commentPr(pr, body));
              postOut = sent.ok ? undefined : sent.out;
              return sent.ok;
            },
          },
          "flaky",
          once.delivery,
          notes.join("\n\n"),
        );
        if (!posted) {
          // 走到这里 false 只能是发送失败：外层 if 已确认 landPosted 为 false，postLandOnce 里不会命中「发过就跳过」。
          // A false here can only be a failed post: the outer if already established landPosted is false, so postLandOnce
          // can't have hit its "already posted, skip" path.
          const first = (postOut ?? "").trim().split("\n")[0] ?? "";
          console.warn(t(`  ⚠ #${issue.id} flaky 的 PR 评论发送失败，本次运行不再重试：${first}`, `  ⚠ #${issue.id} posting the flaky PR comment failed; it won't be retried in this run: ${first}`));
          landPostedMarks.add(landOnceMark("flaky", once.delivery));
        }
      } else landPostedMarks.add(landOnceMark("flaky", once.delivery));
    }
  }

  // 外部 PR 一律留给人合并：不 rebase、不合并，只报告 review 与门槛结果。
  // External PRs are always left for a human to merge: no rebase, no merge, only the review and gate results are reported.
  if (isExternal(issue)) {
    await gitRemoteOrThrow(["fetch", REMOTE, issue.target]);
    const clean = trySh("git", ["merge-tree", "--write-tree", "--name-only", targetRef(issue), issue.branch]).ok;
    leaveForHuman(
      issue,
      pr,
      M.reasonExternal(result.verdict, result.gate.ok) + (clean ? "" : M.reasonExternalConflict(targetRef(issue), issue.target)),
    );
    console.log(t(`  ◐ #${issue.id} 外部 PR #${pr}，留给人合并`, `  ◐ #${issue.id} external PR #${pr}, left for a human to merge`));
    return;
  }
  // 验收说明缺失或格式不对：正文里已经有警告，下面每条留给人的路径都把它附进原因（外部 PR 本来就不自动合并，不走这里）。
  // Acceptance notes missing or badly formatted: the body already has a warning, and every leave-for-human path below adds it to the reason (external PRs never auto-merge, so they don't come here).
  const notesNote = notesProblems.length
    ? M.reasonNotes(notesProblems.join(M.sep))
    : "";
  // 改了页面的议题，浏览器验收是自动合并的硬条件（src/browser-gate.ts）；不满足时同样附进每条留给人的原因。
  // For tickets that change pages, the browser check is a hard condition for auto-merge (src/browser-gate.ts); when unmet it's likewise added to every leave-for-human reason.
  // verify 用完轮数仍没收尾（会话没输出 VERIFIED，#775 PR 验收 must-fix 1）时，RESULT.md 可能还是全 ✅——这个缺口
  // browser-gate 看不到，结论在 Reviewed.verifyPassed 里，并进同一个 block（fail-closed，不动 browser-gate.ts）。
  // 页面议题按 isPageTicket 的口径用最终 diff 重判（复验 must-fix 1）：恢复路径的老标记没有 verifyPassed 时也按
  // 没通过挡——只写了 Browser check、diff 没命中 pagePaths 的议题 browserStale 同样不成立，不挡会被自动合并。
  // When verify ran out of rounds without finishing (the session output no VERIFIED, #775 PR acceptance must-fix 1),
  // RESULT.md may still be all ✅ — a gap browser-gate can't see; the verdict sits in Reviewed.verifyPassed and merges
  // into the same block (fail-closed, browser-gate.ts untouched). The page ticket is re-judged from the final diff
  // per isPageTicket (re-review must-fix 1): a resume from an old marker without verifyPassed is held as not passed
  // too — a ticket whose Browser check is in the body but whose diff misses pagePaths isn't held by browserStale
  // either, and without this it would auto-merge.
  const verifyNote = verifyBlocksMerge(
    isPageTicket({ hasBrowser: DOC.hasBrowser, browserCheck: issue.browserCheck, changed: result.changed, pagePaths: project.browser.pagePaths }),
    result.verifyPassed,
  ) ? M.reasonVerifyNotFinished : "";
  const browserBlock = [
    browserVerdict(
      { pages: pageChanged, hasBrowser: DOC.hasBrowser, browser: result.browser, tag: result.browserTag, stale: result.browserStale, verdict: result.browserVerdict },
      M,
    ).block,
    verifyNote,
  ].filter(Boolean).join("\n\n") || undefined;
  const browserNote = browserBlock ? `\n\n${browserBlock}` : "";
  // 终端也逐条写缺什么（和 PR 评论同一段原因）。 / The terminal also lists what's missing (the same reason as the PR comment).
  const logBrowserBlock = () => browserBlock && console.log(`    ${browserBlock}`);
  if (result.verdict !== "merge") {
    // 开工后 main 上合进了改同一处的议题：先 rebase 好再交给人，免得人审的是一个合不进去的 PR。
    // A ticket changing the same spot merged into main after this one started: rebase first, so the human doesn't review a PR that can't merge.
    const rebased = result.gate.ok ? await rebaseIfConflicting(issue, pr, host) : { note: "", skipEvent: false };
    leaveForHuman(
      issue,
      pr,
      (result.verdict === "revise"
        ? M.reasonReviseMax(REVISE_MAX)
        : M.reasonReviewerPr) +
        rebased.note +
        notesNote +
        browserNote,
      // rebase 失败的事件 rebaseIfConflicting 里记过了，这里不再记（#274 一条失败只记一条）。verdict "pr"（reviewer
      // 要求人审）经 landLeaveEvent 归 policy、reason reviewer hold（#864）；revise 用满与没给 verdict 仍是 unknown。
      // 门槛失败（gate.ok 为 false，verdict 又不是 merge 才走到这）时 landLeaveEvent 返回 null：门槛失败的事件
      // gateAndCollect 已记过，再记一条 policy 就重复了（#879），gateAndCollect 那条更根本。
      // A failed rebase's event is already recorded in rebaseIfConflicting; don't record again here (one failure, one
      // event, #274). Verdict "pr" (a reviewer-requested human review) goes through landLeaveEvent to policy with the
      // reason "reviewer hold" (#864); revise-maxed and a missing verdict stay unknown. With a failed gate (gate.ok
      // false; only a verdict other than merge reaches this branch) landLeaveEvent returns null: the gate failure's
      // event was already recorded in gateAndCollect and a second policy event would duplicate it (#879) — the
      // gateAndCollect one is the more fundamental cause.
      rebased.skipEvent ? null : landLeaveEvent(result.verdict, result.gate.ok),
    );
    console.log(t(`  ◐ #${issue.id} 留 PR #${pr} 等人审`, `  ◐ #${issue.id} PR #${pr} left for review`));
    logBrowserBlock();
    return;
  }
  if (!result.gate.ok) {
    // 门槛失败的事件 gateAndCollect 里已经记过（#273），这里传 null。 / The gate failure's event is already recorded in gateAndCollect (#273); pass null here.
    // 认出了具体失败的门槛项就逐行列出（#692），拿不到（空数组、恢复路径上没有这个字段）退回通用文案、输出逐字不变。
    // With concrete failed gate items picked out, list them (#692); without them (empty, or the field is absent on the resume path) fall back to the generic text, byte-for-byte unchanged.
    leaveForHuman(issue, pr, `${M.reasonGate}${notesNote}${browserNote}`, null, failuresAction(result.gate.failed?.length ? result.gate.failed : [M.reasonGate], actionPrLink(issue, pr), M));
    console.log(t(`  ◐ #${issue.id} 门槛失败，留 PR #${pr}`, `  ◐ #${issue.id} gate failed; PR #${pr} left open`));
    logBrowserBlock();
    return;
  }
  // 门槛「通过」只来自结果文件（podman 返回 125 / 255，#928 评审）：文件可被门槛里的后台进程伪造，不自动合并、留 PR 写明原因。
  // 「标记 → 不自动合并」的判定在 unverifiedHold 一处（rebaseAndMerge 共用），锁进单测。
  // The gate's "pass" came only from the result file (podman returned 125 / 255, #928 review): a background process in the gate can forge the file, so no auto-merge; leave the PR with the reason.
  // The "flag → no auto-merge" decision sits in unverifiedHold alone (shared with rebaseAndMerge), locked by unit tests.
  const hold = unverifiedHold(result.gate, M);
  if (hold !== null) {
    leaveForHuman(issue, pr, `${hold}${notesNote}${browserNote}`);
    console.log(t(`  ◐ #${issue.id} 门槛通过只来自结果文件，没法确认，留 PR #${pr}`, `  ◐ #${issue.id} the gate pass came only from the result file and can't be confirmed; PR #${pr} left open`));
    logBrowserBlock();
    return;
  }
  // fix 改了代码、门槛重跑过了，但 fix 之后的复审没通过（#70）：不自动合并。
  // The fix changed code and the gate rerun passed, but the re-review after the fix didn't pass (#70): no auto-merge.
  if (result.reReview && !result.reReview.pass) {
    leaveForHuman(issue, pr, `${M.reasonReReview("fix", result.reReview.summary)}${notesNote}${browserNote}`, undefined,
      failuresAction([result.reReview.summary], actionPrLink(issue, pr), M));
    console.log(t(`  ◐ #${issue.id} fix 之后的复审没通过，留 PR #${pr}`, `  ◐ #${issue.id} re-review after the fix failed; PR #${pr} left open`));
    logBrowserBlock();
    return;
  }
  // fix 跑过、门槛重跑过了，但 fix 前或 fix 后的 HEAD 取不到，没法确定 fix 改了什么、没复审（#73）：不自动合并。
  // The fix ran and the gate rerun passed, but the HEAD before or after the fix was unreadable, so the fix wasn't re-reviewed (#73): no auto-merge.
  if (result.fixHeadUnknown) {
    leaveForHuman(issue, pr, `${M.reasonHeadUnknown}${notesNote}${browserNote}`);
    console.log(t(`  ◐ #${issue.id} 取不到 fix 前后的 HEAD，未复审，留 PR #${pr}`, `  ◐ #${issue.id} couldn't read HEAD before/after the fix; not re-reviewed, PR #${pr} left open`));
    logBrowserBlock();
    return;
  }
  // 议题的最终 diff 改到了受保护路径，或配了规则却取不到 diff（fail-closed）：不自动合并（docs/adr/0003-protected-paths.md）。
  // The ticket's final diff touches protected paths, or rules are configured but the diff is unreadable (fail-closed): no auto-merge (docs/adr/0003-protected-paths.md).
  // 议题实现指引里 `- **Protected**` 允许的命中不算，原因只列没被允许的（#76）。 / Hits allowed by the ticket guide's `- **Protected**` don't count; the reason lists only the rest (#76).
  const protectedReason = protectedBlock(result.changed, project.protectedPaths, M, issue.allowProtected ?? []);
  if (protectedReason) {
    // 策略阻断归 policy（S09b，#274）：受保护路径挡合并是流水线主动挡的，不是代码或环境出错。
    // A policy block lands in policy (S09b, #274): protected paths holding the merge is the pipeline actively blocking, not code or the environment failing.
    // 指引列了放行项但没人确认时，告诉人怎么放行（验收 H2）；标签先建好，人才打得上。
    // When the guide lists entries nobody confirmed, tell the human how to allow them (acceptance H2); create the label first so they can apply it.
    const pending = issue.protectedPending ?? [];
    if (pending.length > 0) attempt(() => forge.ensureLabel(LABEL.allowProtected, "b60205", M.allowProtectedLabelDesc));
    const grantHint = pending.length > 0 ? M.protectedNeedsLabel(pending, LABEL.allowProtected) : "";
    // 通知的「需要你做」段列的还是挡合并的文件，与 protectedBlock 同口径（去掉议题放行的命中，#669）；取不到 diff 时不列文件。
    // The notification's "what you need to do" section also lists the files holding the merge, the same view as
    // protectedBlock (ticket-allowed hits dropped, #669); no files when the diff is unreadable.
    const blockedFiles = result.changed === undefined
      ? undefined
      : splitAllowed(protectedHits(result.changed, project.protectedPaths), issue.allowProtected ?? []).blocked.map((h) => h.file);
    leaveForHuman(issue, pr, `${protectedReason}${grantHint}${notesNote}${browserNote}`, { phase: "land", class: "policy" },
      protectedAction(blockedFiles, actionPrLink(issue, pr), LABEL.allowProtected, M));
    console.log(t(`  ◐ #${issue.id} 受保护路径检查没通过，留 PR #${pr}`, `  ◐ #${issue.id} protected-path check failed; PR #${pr} left open`));
    logBrowserBlock();
    return;
  }
  // reviewer 给了 merge、门槛也过了，但验收说明不合格：照样不自动合并。
  // The reviewer said merge and the gate passed, but the acceptance notes are invalid: still no auto-merge.
  if (notesProblems.length > 0) {
    leaveForHuman(issue, pr, `${notesNote}${browserNote}`.trimStart());
    console.log(
      result.notes === undefined
        ? t(`  ◐ #${issue.id} 验收说明缺失，留 PR #${pr}`, `  ◐ #${issue.id} acceptance notes missing; PR #${pr} left open`)
        : t(`  ◐ #${issue.id} 验收说明格式不对，留 PR #${pr}`, `  ◐ #${issue.id} acceptance notes badly formatted; PR #${pr} left open`),
    );
    logBrowserBlock();
    return;
  }
  // reviewer 给了 merge、门槛和验收说明都过了，但改了页面而浏览器验收不满足：不自动合并。
  // The reviewer said merge and the gate and acceptance notes passed, but pages changed and the browser check falls short: no auto-merge.
  if (browserBlock) {
    // 同上：浏览器验收挡合并也是策略阻断，归 policy。 / Same as above: the browser check holding the merge is a policy block too, class policy.
    // 通知的「需要你做」段逐条列缺什么（输入同上面 browserVerdict 那组）；没配浏览器验收时就是 browserBlock 原文（#669）。
    // The notification's "what you need to do" section lists what's missing one per line (the same inputs as browserVerdict
    // above); with no browser check configured it's the browserBlock text verbatim (#669).
    const problems = DOC.hasBrowser
      ? [...browserProblems(result.browser, result.browserTag, M, result.browserStale, result.browserVerdict), ...(verifyNote ? [verifyNote] : [])]
      : [browserBlock];
    leaveForHuman(issue, pr, browserBlock, { phase: "land", class: "policy" }, failuresAction(problems, actionPrLink(issue, pr), M));
    console.log(
      DOC.hasBrowser
        ? t(`  ◐ #${issue.id} 改了页面，浏览器验收不满足，留 PR #${pr}`, `  ◐ #${issue.id} changed pages and the browser check falls short; PR #${pr} left open`)
        : t(`  ◐ #${issue.id} 改了页面、本项目没配浏览器验收，留 PR #${pr}`, `  ◐ #${issue.id} changed pages but this project has no browser check configured; PR #${pr} left open`),
    );
    logBrowserBlock();
    return;
  }
  // 试跑期（autoMerge: false）：全程都过了也只留 PR，人看过再合并。
  // Trial period (autoMerge: false): even when everything passes, leave the PR for a human to check and merge.
  if (!project.autoMerge) {
    const rebased = await rebaseIfConflicting(issue, pr, host);
    const reason = `${M.reasonAutoMergeOff}${rebased.note}`;
    leaveForHuman(issue, pr, reason, rebased.skipEvent ? null : undefined, rerunAction(reason, actionPrLink(issue, pr), M), "prAwaitingMerge");
    console.log(t(`  ◐ #${issue.id} 全部通过，autoMerge 关着，留 PR #${pr} 等人合并`, `  ◐ #${issue.id} passed everything; autoMerge is off, PR #${pr} left for a human to merge`));
    return;
  }
  await finishMerge(issue, pr, host, result.gate.tier);
}

/**
 * 自动合并收尾（land 的最后一步，也是 resumeMerging 接着做的那一步）：等检查 → 合并 → 删分支。整个过程议题上带 sandcastle:merging。
 * The auto-merge finish (the last step of land, and the step resumeMerging continues): wait for checks → merge → delete the branch. The ticket carries sandcastle:merging throughout.
 */
async function finishMerge(issue: Issue, pr: string, host: HostGap, tier: GateTier, forceRebase = false): Promise<"merged" | "left"> {
  // 先合并的议题可能让这个冲突：rebase 到最新的 origin/main（冲突交给 agent）、重跑门槛，再合并一次。
  // 一致性检查要先在宿主机上查：没有文本冲突时平台会照样合并，坏掉的状态就进了 main。
  // An earlier merge may make this one conflict: rebase onto the latest origin/main (conflicts go to the agent), rerun the gate, and merge again.
  // The integrity check must run on the host first: without a text conflict the forge would merge anyway, putting the broken state into main.
  await gitRemoteOrThrow(["fetch", REMOTE, issue.target]);
  // main-broken 修好后的恢复（#86）强制走 rebase 补救：被挡时的门槛是对着坏 main 跑的，必须重跑，
  // 所以不等检查、直接 rebase；brokenOut 是给 rebase 失败时评论看的恢复说明。
  // The resume after main-broken was fixed (#86) forces rebase recovery: the gate ran against the broken main and
  // must rerun, so checks aren't awaited and it goes straight to the rebase; brokenOut is the resume note for the comment if the rebase fails.
  const chainOk = forceRebase ? false : trySh("sh", ["-c", integrityOk(issue.branch)]).ok;
  // 合并守卫（#594、ADR 0016）：PR 的 base 必须与议题解析出的目标分支一致，读不到也按不一致拒绝（fail-closed）——
  // 人把 PR 的 base 改去了别的分支、或平台读不出来时留给人工。守卫放在 mergeWhenReady 之前：land 和
  // resumeMerging 都经过 finishMerge，自动合并的每条路径都被它挡到（目标等于 baseBranch 的议题也过守卫）。
  // The merge guard (#594, ADR 0016): the PR's base must equal the ticket's resolved target branch, and an unreadable
  // base refuses as a mismatch (fail-closed) — a PR a human retargeted, or a base the platform can't read, is left for
  // a human. The guard sits before mergeWhenReady: land and resumeMerging both pass through finishMerge, so every
  // auto-merge path runs into it (tickets whose target is the baseBranch pass the guard too).
  const guardView = attempt(() => forge.viewPr(pr));
  const guardBlock = mergeBlock(guardView.ok ? guardView.value?.base : undefined, issue.target);
  if (guardBlock !== undefined) {
    // 从 resume 进来时议题上带着 merging，留给人的出口不去它（leaveForHuman 只贴 pr-open 和评论），先摘掉再留。
    // A resume enters with merging on the ticket and the leave-for-human exit won't take it off (leaveForHuman only
    // adds pr-open and comments), so remove it first.
    attempt(() => forge.removeLabel(issue.id, LABEL.merging));
    leaveForHuman(issue, pr, guardBlock, { phase: "merge", class: "policy" });
    // 宿主机日志也打一行（#619）：恢复路径（waiting-main / merging）里守卫拒绝原先只有 PR 评论和 events.jsonl
    // 有记录，日志直接跳到「已释放认领」，看不出为什么没合并。
    // A host-log line too (#619): on the resume paths (waiting-main / merging) a guard refusal used to be recorded
    // only in the PR comment and events.jsonl, and the log jumped straight to "released the claim" with no why.
    console.log(guardRefusedLine(issue.id, guardBlock, pr));
    return "left";
  }
  // 等检查 → 合并 → 分支保护 / rebase 补救 → 留 PR（merge-flow.ts）。rebase 补救失败（MergeResult 的 ok:false）时在这里
  // 记一条 rebase 事件（S09b，#274；类别 mergeFailureClass、held → policy，ADR 0007），并置 rebaseEvent：随后 merge-flow 的
  // leaveForHuman 跳过默认的 merge 事件——同一次失败只记一条（本议题 decided 评论）。merge-flow.ts 不能改（ADR 0003），
  // 所以把传给它的 deps 的 leaveForHuman 包一层。
  // Wait for checks → merge → branch protection → rebase recovery → leave the PR (merge-flow.ts). A failed rebase recovery
  // (MergeResult's ok:false) records one rebase event here (S09b, #274; class from mergeFailureClass, held → policy, ADR 0007)
  // and sets rebaseEvent, so merge-flow's leaveForHuman then skips its default merge event — one failure, one event (this
  // ticket's decided comment). merge-flow.ts can't change (ADR 0003), so the leaveForHuman in its deps is wrapped here.
  // 等完检查、合并前直接被 main-broken 挡下（merge-flow 的 holdOf）也归 policy：withMergeEvents 把 mainBrokenHold 一起包上，
  // 返回非空（含 fail-closed）时 leaveForHuman 记 merge / policy，和 rebase 路径的 held → policy 一致（ADR 0007）。
  // A direct main-broken hold after the checks (merge-flow's holdOf) is policy too: withMergeEvents also wraps mainBrokenHold,
  // so a non-empty result (fail-closed included) makes leaveForHuman record merge / policy, matching held → policy on the rebase path (ADR 0007).
  // 检查失败留 PR 的那条事件带上失败的检查名（#1411）：withMergeEvents 包 forge.prChecks 记下最近一轮失败的检查，随 event 传进
  // leaveForHuman；超时、held、冲突等其余出口的 event 不带 checks。rebase 补救那条自己包（rebaseAndMerge 里，#1413）：
  // force-push 后检查没通过时 rr 带 checks，随下面那条 rebase 事件记下；rebase 冲突、门槛失败等其余 rebase 失败的 rr 不带。
  // The event for a failed check leaving the PR carries the failed check names (#1411): withMergeEvents wraps forge.prChecks to
  // remember the latest round's failed checks and passes them along in event to leaveForHuman; the other exits (a timeout, held,
  // a conflict) carry no checks. The rebase recovery wraps on its own (inside rebaseAndMerge, #1413): when the checks fail after
  // the force-push rr carries checks and they go down with the rebase event below; other rebase failures (a conflict, a failed
  // gate) carry none.
  let rebaseEvent = false;
  // 等检查 / 合并的每个出口前再查一次议题状态（#1232）：落地入口查过没关，等 CI 期间人手动合并了 PR 或关了议题时，
  // mergePr 会失败、流程接着走 rebase 补救（开沙箱、可能 force-push），然后给已关闭的议题贴 pr-open、在已合并的
  // PR 上评论「没合并」。守卫包在 rebase / leave 两个回调外面（merge-flow.ts 的形状不能改，ADR 0003）：已关就不再
  // 补救、不留 PR，打一行跳过并记进 closedThisRun（#519 同款）；查询出错当没关照常走（closed-this-run.ts 有测试）。
  // Re-check the ticket state at every exit of the checks / merge wait (#1232): the landing entry point checked once,
  // and when a human merges the PR or closes the ticket while CI runs, mergePr fails and the flow goes on to rebase
  // recovery (opens a sandbox, may force-push), then sticks pr-open on the closed ticket and comments "not merged" on
  // the merged PR. The guard wraps the rebase / leave callbacks (merge-flow.ts's shape can't change, ADR 0003): when
  // closed, no recovery and no PR left open — one skipped line and a note into closedThisRun (the #519 rule); a failed
  // lookup counts as open and everything proceeds (tested in closed-this-run.ts).
  const closed = closedGuard(
    () => isClosedNow(forge, issue.id),
    () => {
      console.log(t(`  ⏭ #${issue.id} 已被关闭（等检查 / 合并期间有人合并了 PR 或关了议题），跳过收尾`, `  ⏭ #${issue.id} was closed (someone merged the PR or closed it while checks or the merge ran); skipping the finish`));
      closedThisRun.note(issue.id);
    },
  );
  const r = await mergeWhenReady(
    {
      issueId: issue.id,
      pr,
      chainOk,
      brokenOut: forceRebase ? M.mainFixedRebase(checkBranchArg(issue.target)) : `${integrityBroken()}。`,
      rebase: closed.rebase(async () => {
        const rr = await untilAfterLimit(`rebase #${issue.id}`, () => rebaseAndMerge(issue, pr, host), undefined, { comment: limitedComment(issue.id) });
        if (!rr.ok) {
          recordIssueFailure(rr.reason, { issue: issue.id, phase: "rebase", class: mergeFailureClass(rr), notify: "leftForHuman", checks: rr.checks });
          rebaseEvent = true;
        }
        return rr;
      }),
    },
    withMergeEvents(mergeDeps(issue, pr, host), closed.leave((reason, event) => leaveForHuman(issue, pr, reason, event, rerunAction(reason, actionPrLink(issue, pr), M))), () => rebaseEvent),
  );
  if (r === "left") return "left";
  await gitRemote(["push", REMOTE, "--delete", issue.branch]);
  trySh("git", ["branch", "-D", issue.branch]);
  // 目标分支不是 base 时点出合并去向（ADR 0016）；目标是 base 保持原行不变。
  // Point out where the ticket landed when the target isn't base (ADR 0016); a base target keeps the line as before.
  const landed = issue.target !== BASE_BRANCH ? ` → ${issue.target}` : "";
  console.log(t(`  ✓ #${issue.id} 已合并（PR #${pr}）${landed}`, `  ✓ #${issue.id} merged (PR #${pr})${landed}`));
  noteMerged(tier, issue.target);
  // 合并成功就记进集合（#519）：`closes #n` 异步关议题时 forge 列表有滞后，不记的话下一轮调度又把刚合并的议题
  // 开工一次（白占一个空位、白跑一次 implement——议题分支已删，会话只能落到「没有改动」）。记录不看 issueState
  // 的查询结果：合并成功本身就是要记的事实。
  // Note the ticket on merge success (#519): the forge's listing lags while `closes #n` closes asynchronously; without
  // this the next pass starts the just-merged ticket again (a wasted slot and implement session — its branch is gone,
  // so the session can only end with "no changes"). The note ignores issueState's result: the merge itself is the fact.
  closedThisRun.note(issue.id);
  // 不再只依赖 forge 的 `closes` 关键字：合并后主动关议题，先查已关就不调（GitLab 的 closeIssue 先评论再关，
  // 已关闭时会多留一条评论）。关不上只警告、绝不抛——这里抛了会让已合并的议题走失败出口被打 stuck。
  // 目标分支不是 base 时平台根本不会按 `closes` 关议题（PR 不落默认分支），换 mergedTo 文案自己关并指路
  // promote（#594、ADR 0016）；目标仍是 base 的议题保持原 mergedClosed 文案。
  // Don't rely on the forge's `closes` keyword alone: close the ticket proactively after the merge, checking first so
  // it isn't called when already closed (GitLab's closeIssue comments before closing and would leave an extra comment).
  // A failure only warns and never throws — throwing here would send the already-merged ticket down the failure exit
  // and get it stuck. With a target other than base the forge won't close via `closes` at all (the PR doesn't land on
  // the default branch), so the mergedTo wording closes it here and points at promote (#594, ADR 0016); a base target
  // keeps the original mergedClosed wording.
  const closedIssue = closeAfterMerge(forge, issue.id, issue.target !== BASE_BRANCH ? M.mergedTo(issue.target, `#${pr}`) : M.mergedClosed(`#${pr}`));
  if (closedIssue.warn !== undefined) {
    console.warn(t(`  ⚠ #${issue.id} 关议题失败：`, `  ⚠ #${issue.id}: closing the issue failed: `) + closedIssue.warn.slice(0, 200));
  }
  // 合并成功记进本地 merges.jsonl（#395）：merged24h 从这里算；rebase 后的合并也走这条尾路，不漏记。追加失败只警告。
  // Record the successful merge in local merges.jsonl (#395): merged24h is derived from it; merges after a rebase flow
  // through this same tail, so they aren't missed. An append failure only warns.
  appendMerge(process.cwd(), { issue: issue.id, pr, at: new Date().toISOString() });
  return "merged";
}

/**
 * 上次运行在等检查 / 合并时被中断的议题（带 sandcastle:merging）：PR 已开、门槛已过，不重新实现，直接回到 finishMerge。
 * 找不到这个议题自己分支上开着的 PR（人关了 PR、删了分支）就去掉标签，交回 plan 照常调度。
 * 门槛档位已经查不到了，按「按依赖选」记（多算一次，兜底完整测试只会提前、不会漏）。
 * Tickets interrupted last run while waiting for checks / merging (labelled sandcastle:merging): the PR is open and the gate passed, so don't reimplement; go straight back to finishMerge.
 * If there's no open PR on the ticket's own branch (a human closed the PR or deleted the branch), remove the label and hand it back to plan.
 * The gate tier is no longer known, so it's counted as dependency-selected (one extra count only brings the fallback full run forward, never skips it).
 * main-broken 修好后的恢复（afterMainFix，#86）也走这里：强制 rebase、重跑门槛再合并，waiting-main 留到结果出来按结果去（#119）。
 * 返回值（#851，`resumeLand` 据此写交付结束标记）：合并（普通或 afterMainFix）、或 autoMerge 关着留 PR 给人审返回 "ended"；
 * 没有开着的 PR、或本地状态缺失 / 产物校验不过交回 build 重新验证返回 "handedBack"——交回的议题不结束交付，
 * 否则下次 startDelivery 见 ended 会新开交付，破坏「续用同一交付重新验证」。
 * The resume after main-broken was fixed (afterMainFix, #86) also comes through here: a forced rebase reruns the gate before merging, and waiting-main comes off per the outcome once it is in (#119).
 * The return value (#851, `resumeLand` posts the delivery end mark by it): "ended" when merged (plain or afterMainFix) or when autoMerge is off and the PR is left for a human;
 * "handedBack" when there's no open PR or the local state is missing / fails the artifact check and the ticket goes back to build for re-verification —
 * a handed-back ticket doesn't end its delivery, or startDelivery would open a new one on ended, breaking "continue the same delivery and re-verify".
 */
async function resumeMerging(issue: Issue, host: HostGap): Promise<"ended" | "handedBack"> {
  const pr = prFor(issue.id);
  if (!pr || pr.branch !== issue.branch) {
    // 去掉 merging 的同时去掉 waiting-main：议题回到 plan 就离开了「其他关卡都过了、只被 main-broken 挡住」的状态，
    // 残留的话之后因别的原因留下的 PR 会被 resumeWaitingMain 自动合并（#86）。
    // Remove waiting-main along with merging: back in plan, the ticket is no longer "every other gate passed; held only by main-broken",
    // and a lingering label would let resumeWaitingMain auto-merge a PR later left for another reason (#86).
    for (const label of labelsToRemoveOnLeave(LABEL, "merging")) attempt(() => forge.removeLabel(issue.id, label));
    console.log(t(`  ↺ #${issue.id} 带 ${LABEL.merging} 但没有开着的 PR，交回调度`, `  ↺ #${issue.id} is labelled ${LABEL.merging} but has no open PR; handing it back to scheduling`));
    return "handedBack";
  }
  // 本地分支被删了（或在别的机器上中断的）就从远端取回：rebase 补救和一致性检查都看本地分支。
  // If the local branch is gone (or the run was interrupted on another machine), fetch it from the remote: rebase recovery and the integrity check read the local branch.
  if (!trySh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${issue.branch}`]).ok) {
    await gitRemoteOrThrow(["fetch", REMOTE, `${issue.branch}:${issue.branch}`]);
  }
  if (issue.afterMainFix) {
    // 恢复时已查不到当初挡它的那个议题，用议题自己的目标分支近似（#619）：base 写 main（文案逐字不变），集成分支写分支名。
    // The ticket that held it is no longer findable on resume, so the ticket's own target branch approximates it (#619):
    // base says main (byte-identical wording), an integration branch is named.
    const fixed = checkName(issue.target);
    console.log(t(`  ↻ ${fixed} 修好了，#${issue.id} rebase 后重跑门槛`, `  ↻ ${fixed} is fixed; #${issue.id} reruns the gate after a rebase`));
  } else {
    console.log(t(`  ↻ #${issue.id} 上次运行在等 PR #${pr.id} 的检查 / 合并时中断，接着等，不重新实现`, `  ↻ #${issue.id} was interrupted while waiting for checks / merging PR #${pr.id}; resuming that without reimplementing`));
  }
  if (!project.autoMerge) {
    leaveForHuman(issue, pr.id, M.reasonAutoMergeOff, undefined, rerunAction(M.reasonAutoMergeOff, actionPrLink(issue, pr.id), M), "prAwaitingMerge");
    // afterMainFix 时 waiting-main 留到这里才去（#119）：autoMerge 关着留了 PR，议题已离开「只被 main-broken 挡住」的状态。
    // 先 leaveForHuman 让 pr-open 落上，再去 waiting-main，两步之间崩了下轮只多恢复一次，不会 fail-open。
    // On afterMainFix waiting-main comes off only here (#119): the PR is left with autoMerge off, so the ticket has left
    // "held only by main-broken". leaveForHuman puts pr-open on first and waiting-main comes off second; a crash in
    // between only costs one extra resume next pass, never a fail-open.
    if (issue.afterMainFix) attempt(() => forge.removeLabel(issue.id, LABEL.waitingMain));
    attempt(() => forge.removeLabel(issue.id, LABEL.merging));
    console.log(t(`  ◐ #${issue.id} autoMerge 关着，留 PR #${pr.id} 等人合并`, `  ◐ #${issue.id} autoMerge is off; PR #${pr.id} left for a human to merge`));
    return "ended";
  }
  if (!issue.afterMainFix) {
    // 恢复先对本地交付状态做整体判定（S09c-2 / S09c-3，#290 / #291，ADR 0009）：状态整份丢失（readDeliveryState
    // 返回 null——换机器、清掉 .sandcastle/、升级前就带 merging 的议题）或记的产物校验不过（清单缺失、文件缺失、
    // sha 不符）都不复用上次门槛 / 浏览器验收的通过结果，记一条 resume / incomplete 事件、去掉 merging 交回 build
    // 重新验证（PR 保留；decided 评论：不走 forceRebase，分支已最新会报 rebaseNotBehind；build 的 resumeReviewed
    // 重跑门槛，浏览器验收恢复时本就按过期重跑）。状态在且校验通过、或没记产物（同机器没做浏览器验收的正常续跑）
    // 时照旧 finishMerge。
    // The resume first runs the overall verdict on the local delivery state (S09c-2 / S09c-3, #290 / #291, ADR 0009):
    // a wholly missing state (readDeliveryState returning null — another machine, a wiped .sandcastle/, a ticket
    // already labelled merging before the upgrade) or a failing artifact check (a missing manifest or file, a sha
    // mismatch) means last run's gate / browser-check pass is not reused — record one resume / incomplete event, drop
    // merging and hand the ticket back to build to re-verify (the PR stays; the decided comment: no forceRebase — an
    // up-to-date branch would report rebaseNotBehind; build's resumeReviewed reruns the gate and the browser check is
    // stale on a resume anyway). A present, passing state, or no recorded artifacts (an ordinary same-machine resume
    // without a browser check), goes to finishMerge as before.
    const local = readDeliveryState(process.cwd(), issue.id);
    // 配了 S3 镜像（S12a，#326）先按交付状态里记的产物引用补下载：本地目录没了（换主机、清掉 .sandcastle/artifacts）
    // 而桶里还在就拉回来，再走下面的校验；桶里也没有就什么都没下回来，照旧校验失败交回 build 重新验证（本议题只覆盖
    // 这条恢复路径，inspect / report 的补下载在 #328）。下载的副本同样要过 verifyManifest 的 sha256 校验。
    // With the S3 mirror configured (S12a, #326), first backfill per the artifact references the delivery state records:
    // a directory gone locally (another host, a wiped .sandcastle/artifacts) but still in the bucket comes back down
    // before the checks below; nothing comes back when the bucket lacks it too, and the check fails as before, handing
    // the ticket back to build for re-verification (this ticket covers only this resume path; the inspect / report
    // backfill lives in #328). A downloaded copy still goes through verifyManifest's sha256 check.
    for (const ref of local?.artifacts ?? []) artifactMirror?.ensureLocal(dirname(ref.manifestPath));
    const check = resumeMergeVerdict(local);
    if (!check.ok) {
      recordIssueFailure(undefined, { issue: issue.id, phase: "resume", class: "incomplete", reason: check.reason, state: local });
      for (const label of labelsToRemoveOnLeave(LABEL, "merging")) attempt(() => forge.removeLabel(issue.id, label));
      const line =
        local === null
          ? t(
              `  ↺ #${issue.id} 本地交付状态缺失，去掉 ${LABEL.merging} 交回 build 重新验证，PR #${pr.id} 保留`,
              `  ↺ #${issue.id} local delivery state missing; removing ${LABEL.merging} to hand it back to build for re-verification, PR #${pr.id} stays`,
            )
          : t(
              `  ↺ #${issue.id} 产物清单校验不通过（${check.reason}），去掉 ${LABEL.merging} 交回 build 重新验证，PR #${pr.id} 保留`,
              `  ↺ #${issue.id} artifact manifest verification failed (${check.reason}); removing ${LABEL.merging} to hand it back to build for re-verification, PR #${pr.id} stays`,
            );
      console.log(line);
      return "handedBack";
    }
    await finishMerge(issue, pr.id, host, "selected", false);
    return "ended";
  }
  // 分支已包含最新 origin/main 时（如修复议题没合代码就关了）不能强制 rebase：rebaseAndMerge 会按 rebaseNotBehind
  // 当成合并失败，照普通 finishMerge 走（门槛重跑交给一致性检查判定）。先 fetch，判定对着最新 origin/main 做。
  // When the branch already contains the latest origin/main (e.g. the fix ticket closed without merging code) a forced
  // rebase isn't possible: rebaseAndMerge would report rebaseNotBehind and count as a merge failure, so the plain
  // finishMerge path runs instead (leaving the gate rerun to the integrity check). Fetch first so the check runs against the latest origin/main.
  await gitRemoteOrThrow(["fetch", REMOTE, issue.target]);
  const upToDate = trySh("git", ["merge-base", "--is-ancestor", targetRef(issue), issue.branch]).ok;
  // afterMainFix：waiting-main 不在一开始就去（#119），留到结果出来按结果处理。先清掉这个议题上一轮被挡的记录，
  // finishMerge 里再被挡（rebase 后新开的 main-broken 议题、列议题出错的 fail-closed）会经 markWaitingMain 重新记上。
  // afterMainFix: waiting-main no longer comes off up front (#119); the outcome decides. The ticket's earlier hold record
  // is cleared first, and a fresh hold inside finishMerge (a new main-broken ticket after the rebase, or the fail-closed
  // listing error) records it again through markWaitingMain.
  heldThisResume.delete(issue.id);
  let outcome: ResumeOutcome;
  try {
    outcome = await finishMerge(issue, pr.id, host, "selected", !upToDate);
  } catch (e) {
    // forge 限流（#871）不算失败、不打失败警告，原样抛给外层的 untilForgeQuota 等额度恢复后重跑 resumeLand——重跑时
    // 仍按 main 修好后的恢复处理。但 mergeWhenReady 的 finally 已摘掉 merging、pr-open 早被摘，「有 waiting-main、没
    // merging」不能留到等待结束之后（取消或进程被杀时是 fail-open），所以先重新打 merging（重跑时 mergeWhenReady 再打
    // 一次，幂等）：打上了保留 waiting-main，等待期间进程被杀，下一轮按 merging + waiting-main 走 afterMainFix（#119）；
    // 打不上就摘 waiting-main 再抛（keepWaitingMainOnQuota）。等待期间取消由外层取消分支摘 merging + waiting-main。
    // A forge rate limit (#871) isn't a failure and gets no failure warning; rethrow it to the outer untilForgeQuota,
    // which reruns resumeLand once the quota recovers — still as an after-main-fix resume. But mergeWhenReady's finally
    // has removed merging and pr-open came off long ago, and "waiting-main without merging" must not outlive the wait
    // (fail-open on a cancel or a killed process), so merging goes back on first (mergeWhenReady adds it again on the
    // rerun; idempotent): if that works waiting-main stays, and a process killed during the wait resumes next pass via
    // merging + waiting-main as afterMainFix (#119); if not, waiting-main comes off before the rethrow
    // (keepWaitingMainOnQuota). A cancel during the wait is handled by the outer cancel branch, which drops merging + waiting-main.
    if (isForgeQuota(e)) {
      if (!keepWaitingMainOnQuota(markMerging(issue.id, true))) attempt(() => forge.removeLabel(issue.id, LABEL.waitingMain));
      throw e;
    }
    // 抛错被 catch 时 mergeWhenReady 的 finally 已经去掉 merging，议题已离开「其他关卡都过了、只被 main-broken 挡住」的状态：
    // start 的兜底会打 stuck、下一轮 listIssues([picked, merging]) 捡不到它，保留 waiting-main 起不到「仍走 afterMainFix」的作用，
    // 只会让人去掉 stuck 重新实现后因别的原因留 PR 的议题被 resumeWaitingMain 误自动合并（fail-open），所以去掉再重新抛出。
    // 「中断后下一轮仍走 afterMainFix」只覆盖进程被杀、finally 没跑、merging 还在的情形。
    // When the throw is caught here, mergeWhenReady's finally has already removed merging and the ticket has left
    // "every other gate passed; held only by main-broken": start's fallback marks stuck and listIssues([picked, merging])
    // won't pick it up next pass, so keeping waiting-main would not keep the afterMainFix path alive — it would only let
    // a PR later left for another reason be auto-merged by resumeWaitingMain once a human removes stuck and the ticket
    // is reimplemented (fail-open). Remove it, then rethrow. "Next pass still afterMainFix" covers only a killed
    // process (the finally never ran; merging is still on).
    if (removeWaitingMainAfterResume("threw")) attempt(() => forge.removeLabel(issue.id, LABEL.waitingMain));
    console.warn(t(`  ⚠ #${issue.id} 恢复合并出错，去掉 ${LABEL.waitingMain}（merging 已被去掉，下一轮不再按 main 修好后的恢复处理）：`, `  ⚠ Resuming the merge of #${issue.id} failed; removing ${LABEL.waitingMain} (merging is already off, so the next pass no longer treats it as an after-main-fix resume): `) + errorLine(e));
    throw e;
  }
  // 合并了、或因别的原因留 PR（pr-open 已在 merge-flow 的 leaveForHuman 里先落上）→ 去 waiting-main；又被挡住 → 保留。
  // Merged, or the PR left for another reason (pr-open already on via merge-flow's leaveForHuman) → waiting-main comes
  // off; held again → it stays.
  if (removeWaitingMainAfterResume(heldThisResume.has(issue.id) ? "held" : outcome)) {
    attempt(() => forge.removeLabel(issue.id, LABEL.waitingMain));
  }
  return "ended";
}

/**
 * 恢复合并的外层包装（#851，仿 `land`）：结束时在议题上写交付结束标记——resumeMerging 返回 "ended"（合并，或
 * autoMerge 关着留 PR 给人审）写 ok；中途抛错写 failed 并重新抛出。retryTransient 重试的是这层：第一次抛错写上
 * failed 后重试成功也不再改写（endDeliveryMark 见标记已结束就不再发评论、本地已 ended 不重写），与 land 语义一致。
 * 返回 "handedBack"（没有开着的 PR、本地状态缺失 / 产物校验不过交回 build）不写标记：交回 build 后要续用同一交付
 * 重新验证，startDelivery 见 ended 会错误地开新交付。
 * The resume-merging wrapper (#851, after `land`'s shape): posts the delivery end mark on the ticket at the end — ok
 * when resumeMerging returned "ended" (merged, or a PR left for a human with autoMerge off); failed plus a rethrow
 * when it threw midway. retryTransient retries this layer: after a first throw posts failed, a successful retry
 * neither reposts the comment (endDeliveryMark skips an ended mark) nor rewrites the already-ended local state,
 * matching land's semantics. A "handedBack" return (no open PR, or a missing local state / failing artifact check
 * handing the ticket back to build) posts no mark: the hand-back reuses the same delivery for re-verification, and
 * startDelivery would wrongly open a new delivery on ended. A forge rate limit (#868) posts no failed mark either:
 * the error rethrows to untilForgeQuota around landing, which reruns the resume once the quota recovers.
 */
async function resumeLand(issue: Issue, host: HostGap) {
  let result: "ended" | "handedBack";
  try {
    result = await resumeMerging(issue, host);
  } catch (e) {
    // forge 限流不算交付失败（#868）：等额度恢复重跑，可能成功，不抢着写 failed。 / A forge rate limit isn't a delivery failure (#868): the rerun after the quota recovers may still succeed, so no failed mark yet.
    if (isForgeQuota(e)) throw e;
    endDeliveryMark(issue, false);
    throw e;
  }
  if (result === "ended") endDeliveryMark(issue, true);
}

// ---------------------------------------------------------------------------
// main 上定期的兜底完整测试（2026-11-24）
// ---------------------------------------------------------------------------
// 按依赖选测试的议题每合并 MAIN_CHECK_EVERY 个，对当时的 origin/main 跑一次完整测试（排在议题的门槛后面，有议题在等就让位；已开跑的不中断）。
// 兜住依赖图漏选，和「两个议题各自通过、合在一起才坏」。失败就开一个带 LABEL.mainBroken 的修复议题（调度时排最前），
// main-broken 议题开着时其他议题留 PR、不自动合并，见 ADR 0007。状态存在 MAIN_CHECK_FILE：重启后接着计数，失败议题里列出上次通过以来进 main 的提交。
// #603（ADR 0016）起按议题的目标分支分开计数、分开跑：合并到集成分支 A 的议题计在 A 名下，攒够就对 <remote>/A 跑兜底，
// 失败开 A 自己的 main-broken 议题（带 branch:A 标签，修复议题自动以 A 为目标）；baseBranch 的行为一字不变。
// Periodic fallback full run on main (2026-11-24)
// After every MAIN_CHECK_EVERY merged dependency-selected tickets, run the full suite on the origin/main of the moment (queued behind tickets' gates, yielding while a ticket waits; a run already started is not interrupted).
// Catches what the dependency graph misses, and "two tickets that pass alone but break together". On failure open a fix ticket labelled LABEL.mainBroken (scheduled first);
// while a main-broken ticket is open the other tickets are left as PRs instead of auto-merging (see ADR 0007). State lives in MAIN_CHECK_FILE: counting resumes after a restart, and the failure ticket lists commits merged into main since the last pass.
// Since #603 (ADR 0016) the counting and the runs are per target branch: tickets merged into an integration branch A count
// under A, and once enough accumulate the fallback runs against <remote>/A; a failure opens A's own main-broken ticket
// (labelled branch:A, so fix tickets target A automatically). The baseBranch's behaviour is unchanged to the letter.
const MAIN_CHECK_EVERY = project.mainCheckEvery;
const MAIN_CHECK_FILE = ".sandcastle/logs/main-check.json";
const MAIN_CHECK_ID = "main"; // 测试资源后缀 _imain，和议题的 _i<n> 不撞 / test resource suffix _imain, distinct from tickets' _i<n>
// 日志里兜底对象的称呼：base 就叫 main，集成分支直接写分支名（平台文案由 i18n 的 branch 参数渲染成「集成分支 `A`」）。
// What the fallback target is called in logs: base is plain "main", an integration branch is named directly (forge-facing
// text renders it as "integration branch `A`" from the i18n branch argument).
const checkName = (branch: string) => (branch === BASE_BRANCH ? "main" : branch);
// 传给 i18n / texts 的 branch 参数：只在非 base 时给，保证 base 的文案一字不变（#603）。
// The branch argument passed to i18n / texts: only for a non-base branch, keeping the base wording byte-identical (#603).
const checkBranchArg = (branch: string) => (branch === BASE_BRANCH ? undefined : branch);
const readMainCheck = (): MainCheckState => {
  try {
    return parseMainCheck(JSON.parse(readFileSync(MAIN_CHECK_FILE, "utf8")));
  } catch {
    return { lastPass: null, selectedSince: 0 };
  }
};
const writeMainCheck = (s: MainCheckState) => {
  mkdirSync(dirname(MAIN_CHECK_FILE), { recursive: true });
  writeFileSync(MAIN_CHECK_FILE, `${JSON.stringify(s)}\n`);
};
let mainCheckRunning = false;

// PR 验收的后台单飞（#708）：同一时间最多一个验收会话（acceptRunning），不阻塞主循环，但开着时占一个并行空位
// （busy() 由 acceptSlotsTaken 计入，在 plan 之前占、剩下的空位才给 plan / start，#664；ADR 0017「调度」：
// 与交付抢资源时 PR 验收优先——有空位时验收先占、占满时本轮不起，占着时交付少开一个）；
// 设了范围时起会话前先认领 PR、结束释放（#723：本进程的认领键 pr-<id>，评论发到 PR 上）。认领走 claimTicket
// 的只读预检（#739）：别的进程占着就不留评论、同一轮接着挑下一个候选（pickClaimedCandidate），连续失败的 PR
// 由 acceptClaimBackoff 按轮数退避、不再排在候选最前饿死后面的。四个内存挡板挡住重跑（review #708：候选总取第一个没被挡的，不挡就会饿死后面的候选、
// 冲突结论每轮追加、失败会话每轮重跑）：acceptInFlight / acceptFailed 按精确键 id@headSha 挡「正在验」和
// 「已验标记发不上去、会话失败」的（后者本次运行不再验这个 SHA——标记评论是次数的依据，发不出去就不能当
// 验过；失败重跑只持续花钱）；acceptTriedCombos 按组合键 id@headSha@baseSha 挡本次运行里冲突 / base 已解析
// 后 stale 过的组合，挑候选时拿候选当前的 base（只读本地跟踪 ref）精确比对——base 或 head 变了组合键不同、
// 自然重试，同一组合只 recordVerdict 一次；空串 baseSha 的 stale（fetch / head 校验失败）不进组合集合、
// 下一轮再试，但同一 id@headSha 连满 STALE_SKIP_AFTER 轮后由 acceptStaleStreak 计数进 acceptStaleSkipped、
// 本次运行跳过（#716：一直拿不到 base 的候选会一直排在最前，饿死后面的 PR）。已验过的 SHA 由候选筛选挡掉。
// conflict 还会在 acceptOne 里接一次冲突补救（#746）：shouldRemedy 把关——这个 head 已补救过一次、分支正被
// 交付议题占用、自定义沙箱、provider 是 isolated 的都跳过（挂载不挡：#761 起补救会话按会话强制 minimal 挂载）；
// 补救解不了评论请作者自己解决，结果不影响 conflict 结论、组合挡板照记。
// A conflict also gets one conflict-remedy attempt inside acceptOne (#746): shouldRemedy gates it — heads already
// remedied once, branches held by a delivery ticket, custom sandboxes and isolated providers all skip (mounts don't
// gate: since #761 the remedy sessions force minimal mounts per session); a remedy
// that can't resolve posts the comment asking the author to do it, and the outcome never changes the conflict
// verdict or the combo bouncer's record.
// The background single-flight for PR acceptance (#708): at most one acceptance session at a time (acceptRunning),
// never blocking the loop but holding one parallel slot while on (counted in busy() via acceptSlotsTaken, taken
// before plan so the remaining slots go to plan / start, #664; ADR 0017 "scheduling": PR acceptance wins when it
// contends with delivery — with a free slot the acceptance takes it first, with none it skips the pass, and while it
// holds one delivery starts one fewer);
// with a scope the PR is claimed before the session starts and released on the way out (#723: the in-process claim
// key pr-<id>, the comment posted to the PR). The claim goes through claimTicket's read-only pre-check (#739): held
// by another process means no comment at all and the next candidate of the same pass (pickClaimedCandidate), and a
// PR failing in a row is backed off by acceptClaimBackoff per pass, no longer sitting at the front of the list
// starving the ones behind. Four in-memory layers block re-runs
// (review #708: candidates always take the first unblocked one, so without these a front candidate starves the
// rest, conflict verdicts append every pass and failed sessions re-run forever): acceptInFlight / acceptFailed
// block "running right now" and "not accepted again this run" (marker-unpostable, session-failed) by the exact
// id@headSha key — the marker comment is the count's authority, unposted means not accepted, and re-running
// failures only burns money; acceptTriedCombos blocks combinations that conflicted / went stale after the base
// resolved this run by the id@headSha@baseSha combo key, compared exactly against the candidate's current base
// (local tracking ref only) when picking — a changed base or head gives a different key and retries naturally,
// one recordVerdict per combination; a stale with an empty baseSha (fetch / head check failed) stays out of the
// combo set and retries next pass, but after STALE_SKIP_AFTER consecutive rounds on one id@headSha the
// acceptStaleStreak count moves it into acceptStaleSkipped and it is skipped for the rest of the run (#716: a
// candidate that never gets its base would sit at the front forever, starving the PRs behind). Already-accepted
// SHAs are blocked by candidate selection (shas).
let acceptRunning = false;
const acceptInFlight = new Set<string>();
const acceptFailed = new Set<string>();
// 冲突 / base 已解析后 stale 过的组合键（id@headSha@baseSha，由 triedComboKey 给出）：按候选当前的 base 精确
// 比对，base 或 head 变了才重试，同一组合只 recordVerdict 一次。
// Combo keys (id@headSha@baseSha, from triedComboKey) that conflicted / went stale after the base resolved:
// compared exactly against the candidate's current base, retried only when the base or head changed, one
// recordVerdict per combination.
const acceptTriedCombos = new Set<string>();
// 一直拿不到 base 的候选（#716）：空串 baseSha 的 stale 按精确键 id@headSha 连击计数（staleStreak 纯函数维护，
// 其他结果删键清零），连满 STALE_SKIP_AFTER 轮的键进 acceptStaleSkipped、本次运行挑候选时跳过并打一行日志。
// head 变了键就变、计数自然从 0 开始，旧键不删。跳过键单独放一个 Set、不并进 acceptFailed（那是「会话失败 /
// 标记发不出去」的语义，这里只是暂时拿不到 base，下次运行照常再试）。
// Candidates that never get a base (#716): empty-baseSha stales streak-count per the exact id@headSha key (the
// staleStreak pure function maintains it, any other outcome deleting the key), and a key reaching
// STALE_SKIP_AFTER rounds in a row lands in acceptStaleSkipped, skipped when picking candidates for the rest of
// the run with one log line. A changed head changes the key, so the count naturally restarts at 0; old keys stay.
// The skip keys live in their own Set, never merged into acceptFailed (that one means "session failed / marker
// unpostable"; this only means no base for now — the next run retries as usual).
const acceptStaleStreak = new Map<string, number>();
const acceptStaleSkipped = new Set<string>();
// 认领失败的退避表（#739）：键是 PR 号（认领绑的是 PR，不是某个 SHA——head 变了占着认领的还是那张 PR 的），
// recordClaim 维护连续失败次数，claimBackedOff 按轮次判退避；只在进程内存（ADR 0009），不落盘。
// The backoff table for claim failures (#739): keyed by PR number (a claim binds to the PR, not a SHA — a changed
// head still finds the same PR held), recordClaim maintaining the consecutive failures and claimBackedOff deciding
// the backoff by pass; process memory only (ADR 0009), never persisted.
const acceptClaimBackoff: ClaimBackoffState = new Map();
// 验收调度的轮次计数（#739）：schedule() 里拿不到主循环的 pass，这里每进一次验收块加 1，退避的「第几轮」
// 按它算。
// The pass counter for acceptance scheduling (#739): schedule() can't reach the main loop's pass, so this
// increments once per entry into the acceptance block, and the backoff's "which pass" is measured by it.
let acceptPass = 0;

/**
 * 议题合并后记一笔，记在它目标分支的名下（#603）；按依赖选测试的议题攒够 MAIN_CHECK_EVERY 个就在后台对那个
 * 分支开跑兜底（不等它，不占宿主机锁）。
 * Record a merged ticket under its target branch (#603); once MAIN_CHECK_EVERY dependency-selected tickets accumulate
 * there, start the fallback against that branch in the background (not awaited, no host lock).
 */
function noteMerged(tier: GateTier, target: string) {
  // 只动这个议题目标分支的计数，别的分支照旧（branchCheck / withBranchCheck）。 / Only this ticket's target branch's
  // counter moves; other branches are untouched (branchCheck / withBranchCheck).
  const s = readMainCheck();
  const mine = branchCheck(s, target, BASE_BRANCH);
  if (tier === "selected") mine.selectedSince++;
  writeMainCheck(withBranchCheck(s, target, BASE_BRANCH, mine));
  // 全局同时只跑一个兜底（MAIN_CHECK_ID 是测试租户后缀，并发会撞名）；被跳过的分支计数保留，下次合并到它时再触发。
  // Only one fallback runs at a time globally (MAIN_CHECK_ID is the test-tenant suffix; concurrent runs would clash); a
  // skipped branch keeps its counter and triggers again on its next merge.
  if (mine.selectedSince < MAIN_CHECK_EVERY || mainCheckRunning) return;
  mainCheckRunning = true;
  void runMainFullCheck(target)
    .catch((e) =>
      console.warn(
        t(
          `  ⚠ ${checkName(target)} 兜底完整测试没跑成：${e instanceof Error ? e.message : e}（下一个议题合并后再试）`,
          `  ⚠ The fallback full run on ${checkName(target)} didn't run: ${e instanceof Error ? e.message : e} (will retry after the next merge)`,
        ),
      ),
    )
    .finally(() => (mainCheckRunning = false));
}

/**
 * 在沙箱里对 sha 跑一次完整门槛（GATE_FULL=1），跑完扔掉 worktree、分支和测试资源。baseRef 是建 worktree
 * 的兜底基线（本地分支没有时才用，#603 起跟兜底对象走：base 用 BASE_REF、集成分支用 `<remote>/<branch>`）。
 * Run the full gate once on sha in a sandbox (GATE_FULL=1), then discard the worktree, branch and test resources.
 * baseRef is the fallback base for building the worktree (used only without a local branch; since #603 it follows the
 * fallback's target: BASE_REF for base, `<remote>/<branch>` for an integration branch).
 *
 * opts（#658，PR 验收的门槛用）：runId 换掉各处默认的 MAIN_CHECK_ID——测试资源后缀、沙箱标记和门槛日志的
 * issueId 都跟着换（`project.isolation.env(runId)` 组租户 / 库名，和并发的 main 兜底撞不了名；只用字母数字：
 * 带 `-` 可能被项目拒），默认 MAIN_CHECK_ID 行为逐字不变；blankToken 把全部已知平台 token 键（forge 的
 * tokenEnv 加 PLATFORM_TOKEN_KEYS，#726 与验收会话同口径、共用 blankedTokenEnv）在沙箱 env 里清成空串，并传给
 * runGate 把这些键从 stdin 注入的凭据清单里也去掉（配了 runPolicy.credentials 时那层会把 token 发回来，#720
 * 验收意见 1），gate.env 里显式写的这些键也在 runGate 里剔掉（#741）——门槛跑的是 PR 合进 base 的代码，
 * 和验收会话一样不带平台 token（#653）。
 * opts (#658, for the PR-acceptance gate): runId replaces MAIN_CHECK_ID everywhere below — the test-resource
 * suffix, the sandbox marker and the gate log's issueId all follow it (project.isolation.env(runId) builds the
 * tenant / database names, so a concurrent main fallback can't clash; digits and letters only: a dash might be
 * rejected by the project). Default MAIN_CHECK_ID behavior is byte-for-byte unchanged. blankToken blanks every
 * known platform token key (the forge's tokenEnv plus PLATFORM_TOKEN_KEYS, #726 — the acceptance session's
 * convention, shared through blankedTokenEnv) in the sandbox env and is passed down to runGate, which also drops
 * those keys from the stdin-injected credential list (with runPolicy.credentials configured that layer would hand
 * the token back, #720 acceptance review item 1); platform token keys written explicitly in gate.env are dropped
 * in runGate too (#741) — the gate runs the PR-merged-into-base code, tokenless like the
 * acceptance session (#653). prio (#664) is the gate-queue tier, defaulting to "fallback" (this is the main-fallback
 * entry point; the baseline and branch fallbacks below keep it); the PR-acceptance gate passes "accept" so it queues
 * ahead of tickets.
 */
async function fullGateAt(
  sha: string,
  baseRef: string = BASE_REF,
  label?: string,
  opts: { runId?: string; blankToken?: boolean; prio?: GatePriority } = {},
): Promise<ExecResult> {
  const runId = opts.runId ?? MAIN_CHECK_ID;
  // 本地分支先指到这个提交：createSandbox 从本地分支建 worktree（本地没有才从 baseRef 新建，那时的它可能又变了）。
  // Point a local branch at this commit first: createSandbox builds the worktree from the local branch (only without one does it branch from baseRef, which may have moved on).
  const branch = `sandcastle/main-check-${sha.slice(0, 8)}`;
  sh("git", ["branch", "-f", branch, sha]);
  // main 兜底检查也建租户（议题号记 "main"），但不写交付状态——它没有自己的交付状态对象（ADR 0011）。
  // The main fallback check creates tenants too (issue "main") but records no delivery state — it has none of its own (ADR 0011).
  const { env, tenants } = await testEnv(runId);
  // 建沙箱失败时也删本次的租户再抛（下面的 finally 还没生效）。 / A failed sandbox creation drops this run's tenants too before rethrowing (the finally below isn't in effect yet).
  const created = await createdOrDropTenants(runId, tenants, () =>
    mainDeps.createSandbox({
      branch,
      baseBranch: baseRef,
      sandbox: sandboxFor(acceptSandboxEnv(env, project.forge.tokenEnv, !!opts.blankToken)),
      copyToWorktree,
      timeouts: GIT_SETUP_TIMEOUTS,
    }),
  );
  // git 准备命令的读配置竞争原地重试（#852）：只多重试 git 准备这一步，不放宽任何合并关卡。
  // The git-setup config-read race retries in place (#852): only the git setup step retries more; no merge gate is loosened.
  const sandbox = withGitSetupRetry(created);
  try {
    await prepareSandbox(sandbox, runId, "gate", tenants);
    // 撞上资源上限按门槛失败处理（开 main-broken），不当没跑成（#289）。 / A resource limit counts as a gate failure (opens main-broken), not "didn't run" (#289).
    // 「通过」只来自结果文件（#928 评审）：兜底 / 基线 / PR 验收都不能拿它当通过，照改动前的口径当基础设施故障（没跑成）。
    // 判定在 strictGatePass 一处（纯函数，锁进单测），抛 GateInfraError 由 fallbackGateResult 走基础设施故障路径。
    // A "pass" only from the result file (#928 review): neither the fallback, the baseline nor PR acceptance may count it
    // as a pass; treat it as an infrastructure failure (didn't run), as before this change. The decision sits in
    // strictGatePass alone (a pure function locked by unit tests); the GateInfraError goes through fallbackGateResult's
    // infrastructure-failure path.
    return await runGate((c, o) => sandbox.exec(c, o), runId, { ...env, GATE_FULL: "1" }, opts.prio ?? "fallback", label, { blankToken: opts.blankToken, hostDir: sandbox.worktreePath })
      .then((gate) => {
        strictGatePass(gate);
        return gate;
      })
      .catch(fallbackGateResult);
  } finally {
    await closeQuietly(runId, () => sandbox.close());
    await dropTestResources(runId, tenants);
    // 跑完就扔：worktree 里测试留下的文件不要（close 没删掉时强删），再删本地分支
    // Discard when done: files the tests left in the worktree aren't needed (force-remove if close didn't), then delete the local branch
    trySh("git", ["worktree", "remove", "--force", sandbox.worktreePath]);
    trySh("git", ["branch", "-D", branch]);
  }
}

/**
 * 对一个候选 PR 跑一次只读验收（#708，ADR 0017）：流程在 runAcceptOnce（src/accept-session.ts，带注入依赖、
 * 有单测），这里只接线——tempMerge 的 git 在宿主机仓库直接跑（trySh 适配成 {ok, stdout}，remote 照
 * syncTargetBranch 的口径、base 用 PR 自己的 base）；会话从临时分支建沙箱、不调 prepareSandbox（提示词禁止
 * 安装和跑测试）；上下文以宿主机身份读好拼装注入（ADR 0004：会话跑在受保护的运行版本里；ADR 0006：只注入
 * 可信作者的评论）。沙箱 env 把已知平台 token 键清空（forge 的 tokenEnv 加 PLATFORM_TOKEN_KEYS，#713）：容器级
 * env 只在配了 agentApp / runPolicy.credentials 时才清，sandboxFor 里这些空串挡住 .env 和宿主机带进
 * podman run -e 的 token（#706 只管 agent 进程）。
 * 花费按 pr-<id> 统计，不占议题号。runAgent 只在撞限额时自己记事件，其余异常在这里记失败事件（phase accept）
 * 再往上抛：失败时不写结论、不发已验标记。#717 起会话前先读临时合并提交的 diff 做密钥扫描（下面 deps 里的
 * readDiff / knownSecrets：已知凭据值加固定密钥格式，命中强制打回、报告只写文件和行，diff 读不出来也走失败
 * 事件不出结论）。#658 起会话前先对临时合并结果跑完整门槛（下面 deps 里的 runGate：
 * PR 合进 base 的代码、不带 token——容器级 env 和凭据 stdin 注入两层都清，gate.env 里显式写的 token 键也删
 * （#741），重跑才过的文件只写进验收报告
 * 不新建议题，见 #720 验收意见；重跑约定与结论覆盖见 runAcceptOnce）。#722 起结论还在会话结束后发到 PR 上
 * （deps 里的 publish：revise 发 Request changes review、打 `sandcastle:accept-failed`——配了 agentApp 且 forge
 * 支持时以 agent 身份发（ADR 0010），否则退宿主机普通评论；#754 起打回带截图时宿主机身份另发截图评论、正文末尾
 * 指向它；merge 去掉这个标签；human 评论写明留给人和原因；
 * 正文一律 acceptPublishBody：`<!--` 转义、`@mention` 中和、截断、附本地报告路径，首行机器标识（#733：带标识
 * 的评论不回流进验收上下文，留给人的前缀句走 lead、不动首行））。#746 起 conflict 交给冲突补救
 * （runConflictRemedy，shouldRemedy 把关：每个 head 一次、分支没被交付议题占用、非自定义沙箱且 provider 非
 * isolated——会话经 noForgeToken 不签平台 token，#761 起跑在按会话强制 minimal 挂载的补救沙箱里）；补救结果不改变返回的 conflict 结论，补救的异常在
 * 外层 catch 之外单独接住、不记成验收失败，补救 failed 时以宿主机身份把脱敏后的补救评论发到 PR。
 * 开头先 worktree prune——崩溃后残留的 worktree 占着
 * sandcastle/accept-* 分支，tempMerge 的 branch -f 会一直失败、每轮都 stale（孤儿清理只管 sandcastle/issue-*）。
 * Runs one read-only acceptance for a candidate PR (#708, ADR 0017): the flow lives in runAcceptOnce
 * (src/accept-session.ts, dependency-injected and unit-tested); this is only the wiring — tempMerge's git runs
 * straight in the host repository (trySh adapted to {ok, stdout}, remote as syncTargetBranch names it, the base
 * being the PR's own); the session's sandbox rises from the temp branch without prepareSandbox (the prompt forbids
 * installing and running tests); the context is read as the host identity and injected (ADR 0004: the session runs
 * inside the protected running version; ADR 0006: only trusted authors' comments are injected). The sandbox env
 * blanks every known platform token key (the forge's tokenEnv plus PLATFORM_TOKEN_KEYS, #713): container-level env
 * is cleared only with agentApp / runPolicy.credentials configured, and these empty strings in sandboxFor block the
 * tokens .env and the host would bring into podman run -e (#706 covers the agent process only). Spend is tracked
 * per pr-<id>, never per a ticket. runAgent records its own event
 * only on a limit hit; every other throw is recorded here as a failure event (phase accept) and rethrown — no
 * verdict and no accepted marker on failure. Since #717 the temp merge commit's diff is read before the session
 * for a secret scan (readDiff / knownSecrets in the deps below: known credential values plus fixed secret formats;
 * a hit forces a send-back with the report naming only files and lines, and an unreadable diff also takes the
 * failure-event path with no verdict). Since #658 a full gate runs on the temp merge before the session
 * (runGate in the deps below: PR-merged code, tokenless at both layers — the container env and the stdin credential
 * injection — with gate.env's explicitly written token keys deleted too (#741); its rerun-passed files only go
 * into the acceptance report, no tickets, per the #720 acceptance review;
 * rerun rules and verdict override per ADR 0017 / #658, see runAcceptOnce). Since #722 the verdict is also
 * published to the PR once the session ended (publish in the deps: a revise posts a Request changes review and
 * applies `sandcastle:accept-failed` — as the agent when agentApp is configured and the forge supports it (ADR
 * 0010), otherwise a plain host comment; since #754 a send-back with shots posts them as a separate host-identity
 * comment the body points at; a merge removes that label; a human comments why it's left for one; the
 * body is always acceptPublishBody — `<!--` escaped, mentions neutralized, truncated, the local report path
 * attached, headed by the machine mark (#733: marked comments never flow back into the acceptance context; the
 * human prefix sentence goes through lead, keeping the mark first). The head prunes worktrees first — a worktree left over from a crash
 * holds the sandcastle/accept-* branch, tempMerge's branch -f keeps failing and every pass goes stale (the orphan
 * cleanup only handles sandcastle/issue-*). Since #746 a conflict hands the branch to the conflict remedy
 * (runConflictRemedy, gated by shouldRemedy: one attempt per head, a branch no delivery ticket holds, no
 * custom sandbox, and a non-isolated provider — the sessions run tokenless under noForgeToken, in the remedy sandbox forcing minimal mounts per session since #761); the remedy's outcome never
 * changes the returned conflict outcome, its exceptions are caught beside the outer catch so they can't be recorded
 * as an acceptance failure, and a failed remedy posts remedyCommentBody (redacted) to the PR as the host.
 */
async function acceptOne(c: PrAcceptCandidate): Promise<RunAcceptOutcome> {
  trySh("git", ["worktree", "prune"]);
  // trySh 返回 {ok, out}、tempMerge / dropTempMerge 要 {ok, stdout}：适配一次两处用（同步 execFileSync 会短暂
  // 阻塞事件循环，可以接受；与别的 fetch 抢不到就 stale，组合键进挡板——同一组合本次运行不重跑，不重试成循环）。
  // trySh returns {ok, out} while tempMerge / dropTempMerge want {ok, stdout}: adapted once for both (the sync
  // execFileSync briefly blocks the event loop, which is acceptable; losing a race with another fetch means stale,
  // whose combo key enters the blocking set — the same combination never re-runs this run, never a retry loop).
  const gitRun: TempMergeRun = (cmd, args) => {
    const r = trySh(cmd, args);
    return { ok: r.ok, stdout: r.out };
  };
  // 以宿主机身份读注入内容（会话没有平台 token，自己不读）：关联议题逐个读、单个失败只标那一个；评论只留可信
  // 作者的，isTrustedAuthor 抛错当不可信，读评论整体失败传空数组并警告。
  // Read the injected context as the host identity (the session has no platform token and reads nothing itself):
  // each related ticket is read on its own with only that one marked on failure; comments keep trusted authors
  // only, an isTrustedAuthor throw counts as untrusted, and a wholesale comment-read failure passes an empty array with a warning.
  const gatherContext = (): AcceptContextInput => {
    const issues = c.closingIssues.map((n) => {
      try {
        const issue = forge.issue(n);
        return { id: n, title: issue.title, body: issue.body };
      } catch {
        return { id: n, failed: true };
      }
    });
    let comments: { author: string; body: string }[] = [];
    try {
      comments = forge
        .issueComments(c.id)
        .filter((comment) => {
          try {
            return isTrustedAuthor(comment.author);
          } catch {
            return false;
          }
        })
        .map((comment) => ({ author: comment.author.login, body: comment.body }));
    } catch (e) {
      console.warn(t(`  ⚠ 读 #${c.id} 的评论失败（${e instanceof Error ? e.message : e}），验收上下文里当没有评论`, `  ⚠ Reading #${c.id}'s comments failed (${e instanceof Error ? e.message : e}); the acceptance context treats them as none`));
    }
    return { prBody: c.body, issues, comments };
  };
  // PR 相对第一父（base）的改动文件清单（#752）：deps.changedFiles 和 runSession 的浏览器判定共用同一份读法
  // （execFileSync、64 MiB 上限、不 catch）——读失败在 runAcceptOnce 里当碰到了页面、在 runSession 里当要跑浏览器
  // 验收，两边都 fail-closed。
  // The PR's changed-file list against its first parent (#752): one reading shared by deps.changedFiles and runSession's
  // browser decision (execFileSync, 64 MiB cap, uncaught) — a read failure counts as pages touched in runAcceptOnce and
  // as "run the browser check" in runSession, fail-closed on both sides.
  const changedSinceBase = (sha: string): string[] =>
    execFileSync("git", ["diff", "--no-ext-diff", "--no-color", "--no-renames", "--name-only", `${sha}^1`, sha], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] })
      .split("\n")
      .filter((f) => f !== "");
  // BROWSER_RUN 运行时参数的两个取值（进 prompts/accept.md 的 {{BROWSER_RUN}}；提示词正文固定中文，不走 i18n）。
  // The two values of the BROWSER_RUN runtime arg (into prompts/accept.md's {{BROWSER_RUN}}; the prompt body is fixed
  // Chinese, no i18n).
  const BROWSER_RUN_ON = "本次执行浏览器验收：按下面「浏览器验收」一节准备数据、起服务、截图并起 screenshot-checker 逐张核对。";
  const BROWSER_RUN_OFF = "本次不执行浏览器验收（改动没碰到页面，或测试环境没准备好）：跳过「浏览器验收」一节，不准备数据、不起服务、不截图，浏览器验收标签输出 none。";
  const runSession = async (clean: { branch: string; sha: string }, context: string): Promise<{ stdout: string; audit?: { exitCode: number; output: string }; browser?: AcceptBrowser }> => {
    // 浏览器验收跑不跑（#753）：项目有「浏览器验收」节、配了 pagePaths 且 PR 号能安全进租户名 / 产物路径（纯数字，
    // 租户 runId 只认字母数字）时，改动命中 pagePaths 才跑；清单读不出也跑（fail-closed，和 runAcceptOnce 的 pages
    // 判定同口径）。不跑时租户、env 和 prompt 全部照旧。
    // Whether the browser check runs (#753): with a Browser check section, configured pagePaths and a digits-only PR id
    // (safe in the tenant name and artifact paths; a tenant runId takes digits and letters only), it runs when the
    // changes hit pagePaths; an unreadable list runs it too (fail-closed, the same reading as runAcceptOnce's pages
    // decision). Without it, tenants, env and prompt all stay as before.
    const browserWanted = DOC.hasBrowser && project.browser.pagePaths.length > 0 && /^\d+$/.test(c.id);
    let browserRun = false;
    if (browserWanted) {
      try {
        browserRun = pageFiles(changedSinceBase(clean.sha), project.browser.pagePaths).length > 0;
      } catch {
        browserRun = true; // 清单读不出按碰到页面处理 / An unreadable list counts as pages touched.
      }
    }
    // 浏览器验收要测试租户（ADR 0011）：runId pr<id>b 只用字母数字，和门槛的 pr<id> 错开；租户连接串并进沙箱 env，
    // 已知平台 token 键照旧全部清空（acceptSandboxEnv，fullGateAt 同款）。建沙箱失败时 createdOrDropTenants 删掉本次
    // 租户再抛，走 acceptOne 的失败事件路径。
    // The browser check needs test tenants (ADR 0011): runId pr<id>b is digits-and-letters only and stays clear of the
    // gate's pr<id>; tenant connection strings merge into the sandbox env with every known platform token key still
    // blanked (acceptSandboxEnv, as fullGateAt does). A failed sandbox creation drops this run's tenants through
    // createdOrDropTenants before rethrowing, taking acceptOne's failure-event path.
    const browserId = `pr${c.id}b`;
    const { env: tenantEnv, tenants } = browserRun ? await testEnv(browserId) : { env: {}, tenants: [] };
    // baseBranch 也指临时分支：本地分支已存在，它只是建 worktree 的兜底基线。
    // baseBranch points at the temp branch too: the local branch already exists, it's only the fallback base for building the worktree.
    const sandbox = withGitSetupRetry(
      await createdOrDropTenants(browserId, tenants, () =>
        mainDeps.createSandbox({
          branch: clean.branch,
          baseBranch: clean.branch,
          // 容器级 env：跑浏览器验收时租户连接串 + 项目 isolation.env 并进 env，已知平台 token 键全部清空（tokenEnv
          // 去重后和 PLATFORM_TOKEN_KEYS 一起各映射成空串——自定义 forge 的 tokenEnv 可能不在常量里，两处并集才齐，
          // #713/#726）；不跑时照旧只清 token。
          // The container-level env: with the browser check, tenant connection strings plus the project's isolation.env
          // merge in and every known platform token key is blanked (tokenEnv, deduped against PLATFORM_TOKEN_KEYS, maps
          // to "" alongside the constant — a custom forge's tokenEnv may be missing from it, so the union of both is the
          // complete set, #713/#726); without the check, token-blanking only, as before.
          sandbox: sandboxFor(browserRun ? acceptSandboxEnv(tenantEnv, project.forge.tokenEnv, true) : blankedTokenEnv(project.forge.tokenEnv), `pr-${c.id}`),
          copyToWorktree,
          timeouts: GIT_SETUP_TIMEOUTS,
        }),
      ),
    );
    try {
      // audit（#719）：配置了 prAcceptance.audit 时在这个验收沙箱里、agent 会话前跑一次（高危及以上门槛写在命令
      // 里，如 pnpm audit --audit-level=high）。只能在沙箱里跑：PR 能改 .npmrc / pnpmfile，audit 的输出来自不可信
      // 的 PR 代码，遮盖和围栏块在 withAudit 里做。exec 本身抛错（沙箱 / 环境问题）catch 成退出码 -1——也写成
      // 未通过（fail-closed），不像门槛的环境错误那样上抛：门槛输不出结论就没有可验的东西，audit 只是结论之外的
      // 一个检查。必须放在 try 里：放外面的话 exec 抛错会跳过 finally、沙箱关不掉。
      // The audit (#719): with prAcceptance.audit configured it runs once in this acceptance sandbox, before the
      // agent session (the high-or-worse threshold lives in the command, e.g. pnpm audit --audit-level=high). Only
      // ever in the sandbox: a PR can change .npmrc / a pnpmfile, the audit's output comes from untrusted PR code,
      // and the redaction and fencing happen in withAudit. An exec that itself throws (a sandbox / environment
      // problem) is caught as exit code -1 — also written up as failed (fail-closed), not thrown like the gate's
      // environmental errors: without a gate there is no verdict to accept at all, while the audit is one check
      // beside the verdict. It must sit inside the try: outside it, a throwing exec would skip the finally and leave
      // the sandbox unclosed.
      // 限时（review #719）：runAudit 经 asStage 把它当一个阶段跑，上限 stageS、没配时兜底 AUDIT_FALLBACK_TIMEOUT_S，
      // 超时也记 -1——registry 不通时不会一直占着 running 空位；没跑完的命令由下面 finally 关沙箱时停掉。
      // Time-limited (review #719): runAudit runs it as one stage via asStage, capped at stageS or the
      // AUDIT_FALLBACK_TIMEOUT_S fallback, and a timeout is -1 too — an unreachable registry can't hold a running
      // slot forever; an unfinished command stops when the finally below closes the sandbox.
      const audit = project.prAcceptance.audit
        ? await runAudit((cmd) => sandbox.exec(cmd), project.prAcceptance.audit, `audit-${c.id}`, TIMEOUTS.stageS)
        : undefined;
      // 浏览器验收的环境准备（#753）：装依赖（prepareSandbox，accept 阶段——pristine 判定挡住缓存写入，PR 代码
      // 进不了依赖缓存），再把 .claude/ 覆盖回 base（临时合并提交的第一父）的版本：PR 能改写 hook、子代理和
      // skills，覆盖只保证开会话那一刻它们是 base 的版本（这是已知风险，注释即文档）。任一步抛错或覆盖退出码非 0
      // 都不算会话失败：会话照常跑，但 BROWSER_RUN 关掉、browser.envError 带脱敏后的原因，由 #752 的 withBrowser
      // 判成留给人（fail-closed，GateEnvError 和普通 Error 都接住）。
      // The browser check's environment prep (#753): install dependencies (prepareSandbox in the accept phase — the
      // pristine check keeps PR code out of the dependency cache), then overwrite .claude/ back to the base version
      // (the temp merge commit's first parent): a PR can rewrite hooks, subagents and skills, and the overwrite only
      // guarantees they are base's copies when the session starts (a known risk; this comment is the documentation).
      // A throw from either step or a non-zero restore exit never fails the session: it still runs with BROWSER_RUN off
      // and browser.envError carrying the redacted reason, judged by #752's withBrowser into "left for a human"
      // (fail-closed; both GateEnvError and plain Error are caught).
      let browserError: string | undefined;
      if (browserRun) {
        try {
          await prepareSandbox(sandbox, `pr-${c.id}`, "accept", tenants);
          const restored = await sandbox.exec(restoreClaudeFromBase(`${clean.sha}^1`));
          if (restored.exitCode !== 0) browserError = `restoreClaudeFromBase: exit ${restored.exitCode} ${(restored.stderr ?? restored.stdout).trim().slice(0, 500)}`;
        } catch (e) {
          browserError = e instanceof Error ? e.message : String(e);
        }
      }
      // BRANCH / BASE 都传固定提交（PR 的 headSha / 合并提交的第一父）：worktree 里没有本地 PR 分支，origin/<base>
      // 可能已被别的 fetch 推进，传名字会和实际合并用的 base 对不上——prompts/accept.md 的 git log/diff 才对得上。
      // BRANCH / BASE both carry fixed commits (the PR's headSha / the merge commit's first parent): the worktree has
      // no local PR branch and origin/<base> may have been advanced by another fetch, so names wouldn't match the base
      // actually merged against — this is what keeps prompts/accept.md's git log/diff on target.
      // BROWSER_RUN 每次都传（渲染后的 accept 提示词必带这个占位符，缺参数 sandcastle 会报错），值说明本次跑 /
      // 不跑浏览器验收；环境准备失败时按不跑（提示词照旧让会话跳过整节）。
      // BROWSER_RUN goes in every time (the rendered accept prompt always carries the placeholder; a missing arg
      // errors in sandcastle), its value saying whether the browser check runs this time; after a failed environment
      // prep it says not to (the prompt still has the session skip the whole section).
      const run = await runAgent("accept", `pr-${c.id}`, `accept-pr-${c.id}-${c.headSha.slice(0, 7)}`, [], (agent) =>
        sandbox.run({
          name: `accept-pr-${c.id}`,
          maxIterations: 1,
          idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
          agent,
          promptFile: PROMPTS.accept,
          promptArgs: {
            PR_ID: c.id,
            BRANCH: c.headSha,
            BASE: `${clean.sha}^1`,
            ACCEPT_CONTEXT: context,
            BROWSER_RUN: browserRun && browserError === undefined ? BROWSER_RUN_ON : BROWSER_RUN_OFF,
          },
        }),
      );
      // 没跑浏览器验收就到此为止：不收产物、不算 stale，browser 不进返回值（#752 的 withBrowser 按没交产物判）。
      // Without a browser run it ends here: no artifacts collected, no staleness computed, no browser on the return
      // (withBrowser judges it as "no artifacts handed over", #752).
      if (!browserRun) return { stdout: run.stdout, audit };
      // 收产物（#753，必须在 finally 关沙箱之前）：截图和 RESULT 拷进 .sandcastle/artifacts/pr-<id>/<headSha>/1/
      // （delivery 用 headSha，attempt 落在 collectBrowserCheck 的兜底 1）；stale 以临时合并提交为基准
      // （git diff --name-only <sha>，连未提交的改动也算，不带 ..HEAD），取不到为 unknown（fail-closed，ADR 0005）。
      // Collect the artifacts (#753, before the finally closes the sandbox): screenshots and RESULT copied into
      // .sandcastle/artifacts/pr-<id>/<headSha>/1/ (delivery is the headSha; attempt lands on collectBrowserCheck's
      // fallback 1); stale is measured against the temp merge commit (git diff --name-only <sha>, uncommitted changes
      // included, no ..HEAD), unknown when unreadable (fail-closed, ADR 0005).
      const check = collectBrowserCheck(await outputsDir(sandbox), `pr-${c.id}`, { delivery: c.headSha, headSha: c.headSha, browserAt: clean.sha });
      const stale = browserStale(await diffNames(sandbox, clean.sha), project.browser.pagePaths);
      // tags 取 <browser-check> 的全部取值（tagged 只取第一个；多个值不一致时 withBrowser 当没给，#752）；verdict 取
      // <browser-verdict> 的内容。envError 进返回值前脱敏（redactKnown，#704 起的口径）。
      // tags take every <browser-check> value (tagged takes only the first; disagreeing values count as none given in
      // withBrowser, #752); verdict takes the <browser-verdict> contents. envError is redacted before reaching the
      // return (redactKnown, the reading since #704).
      const browser: AcceptBrowser = {
        check,
        tags: [...run.stdout.matchAll(/<browser-check>([\s\S]*?)<\/browser-check>/g)].map((m) => (m[1] ?? "").trim()),
        verdict: tagged(run.stdout, "browser-verdict"),
        stale,
        ...(browserError !== undefined ? { envError: redactKnown(browserError) } : {}),
      };
      return { stdout: run.stdout, audit, browser };
    } finally {
      // 结束后无论成败都清掉 worktree；临时分支由 runAcceptOnce 的 finally（dropTempMerge）删。跑过浏览器验收时
      // 再回收测试资源（先关沙箱再删租户，fullGateAt 同款；没跑过不调——isolation.cleanup 不该在没建租户时白跑）。
      // The worktree goes away regardless of the outcome; the temp branch is dropped by runAcceptOnce's finally
      // (dropTempMerge). After a browser run the test resources are reclaimed too (sandbox closed before tenants
      // dropped, as fullGateAt does; never called without a browser run — isolation.cleanup shouldn't fire when no
      // tenants were built).
      await closeQuietly(`pr-${c.id}`, () => sandbox.close());
      trySh("git", ["worktree", "remove", "--force", sandbox.worktreePath]);
      if (browserRun) await dropTestResources(browserId, tenants);
    }
  };
  // conflict 时的冲突补救（#746，ADR 0017）：临时合并合不进最新 base 时，交付流水线在外部 PR 分支上解冲突、
  // 复审、宿主机普通 push。要不要补救由 shouldRemedy 把关（每个 head 一次、分支空闲、非自定义沙箱、非 isolated
  // provider；挂载不挡——#761 起补救会话跑在按会话强制 minimal 挂载的补救沙箱 project.remedySandbox 里，
  // 非 minimal 配置也能补救）；补救在独立 try/catch 里跑——异常不能落进外层 catch，那里会记成 accept 失败事件，而补救自己的
  // 失败已由 runConflictRemedy 兜成 RemedyResult、发了补救评论，重记会把一次验收放大成两次失败。补救不改变
  // 返回值：conflict 照旧返回（组合挡板记下这个组合），补救 ok 时下一轮对新的远端 head 重新验收，自然衔接。
  // 补救会话不签平台 token（noForgeToken）：解冲突和复审都在沙箱里、宿主机随后用自己的 git 凭据 push，
  // 会话不需要也拿不到任何平台 token（#663 decided 第 3、4、5 条）。
  // The conflict remedy on a conflict (#746, ADR 0017): when the temp merge can't merge the latest base cleanly, the
  // delivery pipeline resolves the conflicts on the external PR branch, re-reviews and pushes plainly from the host.
  // shouldRemedy gates whether to remedy (one attempt per head, a free branch, no custom sandbox, non-isolated
  // provider; mounts don't gate — since #761 the remedy sessions run in the remedy sandbox project.remedySandbox
  // forcing minimal mounts per session, so non-minimal configs remedy too); the remedy runs in its own try/catch — its exceptions must not reach the outer catch, which records
  // an accept failure event, while the remedy's own failures already bottom out as a RemedyResult with the remedy
  // comment posted, and re-recording would amplify one acceptance into two failures. The remedy never changes the
  // returned value: conflict comes back as before (the combo bouncer records it), and an ok remedy is picked up
  // naturally next pass when the new remote head is accepted. The remedy sessions never hold a platform token
  // (noForgeToken): both run in the sandbox and the host pushes with its own git credentials afterwards, so the
  // sessions need no platform token and must not hold one (#663 decisions 3, 4, 5).
  const conflictRemedy = async (baseSha: string): Promise<void> => {
    const judge = shouldRemedy(c, {
      branchBusy: [...running.values()].some((i) => i.branch === c.branch),
      // 自定义 sandbox 不按 runPolicy.mounts 收窄挂载（只有默认沙箱按它收窄），按会话强制 minimal 对它也不生效——不补救。
      // A custom sandbox doesn't narrow mounts by runPolicy.mounts (only the default one does), so forcing minimal per
      // session has no effect for it either — no remedy.
      customSandbox: project.customSandbox,
      isolated: isIsolated(),
    });
    if (!judge.ok) {
      console.log(judge.why);
      return;
    }
    // openSandbox 建的沙箱闭包持有，给 resolveConflicts / reReview 用：runConflictRemedy 先开沙箱、后跑会话，
    // 两个回调只在沙箱开着时被调；取不到当注入依赖的意外失败抛出，runConflictRemedy 兜成 failed。
    // The sandbox openSandbox builds is held in a closure for resolveConflicts / reReview: runConflictRemedy opens
    // the sandbox first and runs the sessions after, so both callbacks are only ever called with it open; an
    // unreadable one throws as an unexpected dependency failure, bottomed out as failed by runConflictRemedy.
    let sandbox: Sandbox | undefined;
    const opened = (): Sandbox => {
      if (sandbox === undefined) throw new Error(t("补救沙箱还没开", "the remedy sandbox isn't open yet"));
      return sandbox;
    };
    const deps: RemedyDeps = {
      run: gitRun,
      remote: REMOTE,
      m: M,
      log: console.log,
      warn: console.warn,
      openSandbox: async () => {
        // 补救会话必须用按会话强制 minimal 挂载的补救沙箱（project.remedySandbox，#761）：默认沙箱项目一定有；
        // undefined（自定义沙箱项目）时抛错，绝不退回主沙箱——主沙箱的 .git 可能可写，agent 写进 .git/config 的
        // 代码会在宿主机随后的 push 里执行（fail-closed）。shouldRemedy 已把自定义沙箱挡下，这是第二道保险。
        // The remedy sessions must use the remedy sandbox forcing minimal mounts per session (project.remedySandbox,
        // #761): default-sandbox projects always have one; undefined (custom-sandbox projects) throws, never falling
        // back to the main sandbox — its .git may be writable, and code the agent writes into .git/config would run in
        // the host's later push (fail-closed). shouldRemedy already gates custom sandboxes; this is the second layer.
        if (project.remedySandbox === undefined) throw new Error(t("补救沙箱缺失：自定义沙箱项目不补救（见 #761）", "the remedy sandbox is missing: custom-sandbox projects don't remedy (see #761)"));
        const s = withGitSetupRetry(
          await mainDeps.createSandbox({
            branch: c.branch,
            baseBranch: `${REMOTE}/${c.base}`,
            // 容器级 env 照验收会话的口径清空平台 token 键（blankedTokenEnv）：.env 和宿主机带进去的
            // token 都不进补救沙箱，会话层再靠 noForgeToken 的凭据清单兜一层（#706 只管 accept 阶段）。
            // The container-level env blanks the platform token keys like the acceptance session (blankedTokenEnv):
            // tokens from .env or the host never reach the remedy sandbox, with the noForgeToken credential list as
            // the second layer at the session level (#706 covers the accept phase only).
            sandbox: sandboxFor(blankedTokenEnv(project.forge.tokenEnv), `pr-${c.id}`, project.remedySandbox),
            copyToWorktree,
            timeouts: GIT_SETUP_TIMEOUTS,
          }),
        );
        sandbox = s;
        // 收尾照 runSession：closeQuietly 吞掉关沙箱的失败，worktree 强删——branch -f 回退不被残留 worktree 挡。
        // The teardown follows runSession: closeQuietly swallows the close failure and the worktree is force-removed,
        // so the branch -f rollback isn't blocked by a leftover worktree.
        const close = async (): Promise<void> => {
          await closeQuietly(`pr-${c.id}`, () => s.close());
          trySh("git", ["worktree", "remove", "--force", s.worktreePath]);
        };
        // prepareSandbox 抛错时还没把 close 交给 runConflictRemedy：这里先关沙箱、删 worktree 再重新抛出（照旧由
        // runConflictRemedy 兜成 failed）——否则残留的 worktree 占着外部 PR 分支，下次同步的 branch -f 和回退都被挡。
        // When prepareSandbox throws, close hasn't reached runConflictRemedy yet: close the sandbox and remove the
        // worktree here before rethrowing (still bottomed out as failed by runConflictRemedy) — otherwise the leftover
        // worktree holds the external PR branch and blocks the next sync's branch -f and the rollback.
        try {
          await prepareSandbox(s, `pr-${c.id}`, "rebase");
        } catch (e) {
          sandbox = undefined;
          await close();
          throw e;
        }
        return { exec: (cmd: string) => s.exec(cmd), close };
      },
      // 解冲突会话用 rebase 阶段的模型（#663 decided 第 4 条），提示词只给分支名和 base：merge 语境下的
      // BRANCH / BASE 与 prompts/accept-conflict.md 的占位符对应。会话结果丢弃（依赖类型只收 Promise<void>）。
      // The resolution session uses the rebase phase's model (#663 decision 4), and the prompt takes just the branch
      // and base: BRANCH / BASE map onto prompts/accept-conflict.md's placeholders in the merge context. The session
      // result is dropped (the dep type only takes Promise<void>).
      resolveConflicts: async () => {
        await runAgent(
          "rebase",
          `pr-${c.id}`,
          `accept-conflict-${c.id}`,
          [],
          (agent) =>
            opened().run({
              name: `accept-conflict-${c.id}`,
              maxIterations: 1,
              idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
              agent,
              promptFile: PROMPTS["accept-conflict"],
              promptArgs: { BRANCH: c.branch, BASE: c.base },
            }),
          undefined,
          { noForgeToken: true },
        );
      },
      // 复审照 rebaseAndMerge 的口径（kind "rebase"、remerge-diff 只看冲突怎么解的）；phase 照传 re-review。
      // The re-review follows rebaseAndMerge (kind "rebase", a remerge-diff showing only how the conflicts were
      // resolved); the phase is passed through as re-review.
      reReview: async () => {
        const { verdict } = await reReviewSession(
          { id: `pr-${c.id}`, title: "", branch: c.branch, target: c.base },
          opened(),
          (phase, name, fn) => runAgent(phase, `pr-${c.id}`, name, [], fn, undefined, { noForgeToken: true }),
          "rebase",
          REMEDY_DIFF_CMD,
        );
        return { pass: verdict.pass, summary: verdict.summary };
      },
      protectedCheck: (files) => protectedBlock(files, project.protectedPaths, M, []),
      // 宿主机普通 push（不 force），参数数组来自 remedyPushArgs（#746 评审抽出的纯函数，测试锁住）：
      // -c core.hooksPath=/dev/null 的纵深防护——agent 在 .git 只读的 minimal 挂载里改不了 hooks，
      // 就算改了宿主机也不执行（#663 decided 第 3 条：git 凭据在宿主机）。
      // A plain host push (no force), the argv from remedyPushArgs (a pure function extracted in the #746 review,
      // test-locked): the -c core.hooksPath=/dev/null defense in depth — in a minimal mount with a read-only .git
      // the agent can't touch hooks, and even if it did the host wouldn't run them (#663 decision 3: git
      // credentials live on the host).
      push: (b) => gitRemote(remedyPushArgs(REMOTE, b)),
    };
    try {
      const r = await runConflictRemedy(deps, c, baseSha);
      // 要不要评论、评论正文由 remedyComment（#746 评审抽出的纯函数，测试锁住）判：只有 failed（解不开、本地
      // 检查不过、受保护路径命中、复审不过、推送失败、分叉 / 领先）返回正文——宿主机身份在 PR 上发补救评论请
      // 作者自己解决；stale 和 ok 返回 undefined 不评论（ok 等下一轮验新 SHA）。原因文本（含 push 输出和异常
      // 文本）进评论前先过 knownSecrets 的值脱敏（remedyCommentBody 里再遮 URL userinfo）。
      // Whether to comment and the body are decided by remedyComment (a pure function extracted in the #746 review,
      // test-locked): only failed (unresolved, failed local checks, a protected-path hit, a failed re-review, a
      // rejected push, divergence / ahead) returns a body — the host identity comments on the PR asking the author
      // to resolve it themselves; stale and ok return undefined and stay silent (ok waits for the new SHA's
      // acceptance next pass). The reason text (push output and exception text included) goes through knownSecrets'
      // values before the comment (remedyCommentBody masks the URL userinfo on top).
      const body = remedyComment(M, c.headSha, r, knownSecrets(sandcastleEnv(), credentialUniverse(project.forge.tokenEnv), notifyUrl).map((s) => s.value));
      if (body !== undefined) {
        const posted = attempt(() => forge.commentPr(c.id, body));
        if (!posted.ok) console.warn(t(`  ⚠ PR #${c.id} 的补救失败评论没发出去：${posted.out}`, `  ⚠ PR #${c.id}: couldn't post the remedy failure comment: ${posted.out}`));
      }
    } catch (e) {
      // 只警告，不记验收失败事件：runAcceptOnce 的 conflict 结论已经记过，下一轮对同一个 head 不再补救
      // （remedyTried 标记只在补救走完 failed 才写；异常时下一轮还能再试一次）。
      // Warn only, no acceptance failure event: runAcceptOnce's conflict verdict is already recorded, and the same
      // head isn't remedied again next pass (the remedyTried mark is written only after a remedy finishes as failed;
      // after a throw the next pass may try once more).
      console.warn(t(`  ⚠ PR #${c.id} 的冲突补救异常（验收结论不受影响）：${e instanceof Error ? e.message : e}`, `  ⚠ PR #${c.id}: the conflict remedy threw (the acceptance verdict is unaffected): ${e instanceof Error ? e.message : e}`));
    }
  };
  try {
    const outcome = await runAcceptOnce(
      {
        tempMerge: (input) => tempMerge({ run: gitRun }, { remote: REMOTE, ...input }),
        dropTempMerge: (branch) => dropTempMerge({ run: gitRun }, branch),
        // 密钥扫描读的 diff（#717）：临时合并提交相对第一父（base）的新增行。不用 sh / trySh——shell.ts 的
        // execFileSync 没设 maxBuffer，默认 1 MiB，大 PR 的 diff 会一直失败；直接 execFileSync、64 MiB 上限，
        // cwd 和 gitRun 一样都是主仓库（process.cwd()）。--no-ext-diff --no-textconv 防 PR 改 .gitattributes
        // 换 diff 驱动藏内容，--no-color --no-renames 把输出形状固定成解析认的样子。失败 / 超上限自己会抛、
        // 不 catch：落到 acceptOne 的失败事件，这次不出结论（fail-closed）。diff 内容进密钥扫描与依赖变化检查；只有依赖清单的增删行（遮盖后）进报告（#718），其余不落任何输出。
        // The diff the secret scan reads (#717): the temp merge commit's added lines against its first parent (the
        // base). Not sh / trySh — shell.ts's execFileSync sets no maxBuffer, and the default 1 MiB cap would keep
        // failing large PRs; execFileSync directly with a 64 MiB cap, its cwd the main repository (process.cwd()),
        // same as gitRun. --no-ext-diff --no-textconv keep a PR from swapping the diff driver via .gitattributes to
        // hide content, and --no-color --no-renames pin the output shape the parser expects. Failures / over-cap
        // throw by themselves, uncaught: they land in acceptOne's failure event with no verdict this round
        // (fail-closed). The diff's content feeds the secret scan and the dependency check; only a dependency manifest's added / removed lines (redacted) reach the report (#718), nothing else reaches any output.
        readDiff: (m) => execFileSync("git", ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "-U0", `${m.sha}^1`, m.sha], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }),
        // 已知凭据原值（照 report.ts 的口径：.env 有值的键、Claude 键、forge token 键、通知 webhook）：
        // 密钥扫描的已知值一层。agentApp 现签的 token 离线拿不到，靠固定格式规则兜底（re-review.ts）。
        // The known credential values (report.ts's convention: the valued .env keys, the Claude keys, the forge
        // token key, the notify webhook): the known-value layer of the secret scan. agentApp's freshly minted
        // tokens are unavailable offline; the fixed-format rules in re-review.ts are the backstop there.
        knownSecrets: () => knownSecrets(sandcastleEnv(), credentialUniverse(project.forge.tokenEnv), notifyUrl),
        // 门槛对临时合并提交跑（#658，ADR 0017）：传 merge 提交的 sha（每次都新）、base 用 BASE_REF，runId 用
        // pr<id>——只用字母数字（project.isolation.env 组租户 / 库名，带 - 可能被项目拒，也不和 main 兜底撞）；
        // blankToken 清空全部已知平台 token 键（#726）：门槛跑的是 PR 合进 base 的代码，和会话一样不带平台
        // token（#653）。跑完丢弃，不起 fix agent；环境类错误照 runGate 的约定上抛（acceptOne 的 catch 记失败
        // 事件，这次不出结论）。
        // The gate runs on the temp merge commit (#658, ADR 0017): it gets the merge commit's sha (new every time)
        // and BASE_REF as the base, with runId pr<id> — digits and letters only (project.isolation.env builds
        // tenant / database names; a dash might be rejected by the project, and it can't clash with the main
        // fallback either). blankToken empties every known platform token key (#726): the gate runs the
        // PR-merged-into-base code, tokenless like the session (#653). Discarded when done, no fix agent;
        // environmental errors throw per runGate's convention (acceptOne's catch records the failure event, no
        // verdict this time).
        runGate: (m) => fullGateAt(m.sha, BASE_REF, t(`PR #${c.id} 验收`, `PR #${c.id} acceptance`), { runId: `pr${c.id}`, blankToken: true, prio: "accept" }),
        // 重跑才过的文件只按项目正则从门槛输出里抽（guide.ts 的 rerunPassedFiles），写进验收报告——验收来源
        // 不开偶发失败议题（#720 验收意见 2：门槛输出来自不可信的 PR 代码，伪造的 GATE_FLAKY 不能让宿主机拿自己的
        // token 新建议题），Sandcastle 自己的门槛新建议题规则不动。
        // The rerun-passed files are extracted from the gate output by the project's regex only (rerunPassedFiles in
        // guide.ts) and go into the acceptance report — the acceptance source opens no flaky tickets (#720 acceptance
        // review item 2: the gate output is untrusted PR code, and a forged GATE_FLAKY must not make the host open
        // tickets with its own token); Sandcastle's own gate keeps its ticket rules unchanged.
        flakyFiles: (output) => rerunPassedFiles(output, project.gate.testFile),
        // PR 的改动文件清单（#752，浏览器判定用）：临时合并提交相对第一父的 --name-only，读法提成上面的
        // changedSinceBase，与 runSession 的浏览器判定共用同一份（读失败两边都 fail-closed）。
        // The PR's changed-file list (#752, for the browser verdict): the temp merge commit's --name-only diff
        // against its first parent, extracted as changedSinceBase above and shared with runSession's browser
        // decision (a read failure is fail-closed on both sides).
        changedFiles: (m) => changedSinceBase(m.sha),
        // 浏览器判定的项目侧输入（#752）：pagePaths 是「改了页面」的口径，hasBrowser 是 PROJECT.md 有没有「浏览器验收」节。
        // The browser verdict's project-side inputs (#752): pagePaths defines "pages changed"; hasBrowser is whether PROJECT.md has a Browser check section.
        pagePaths: project.browser.pagePaths,
        hasBrowser: DOC.hasBrowser,
        // 验收报告跟项目语言（浏览器验收节的结论句与条目）。 / The acceptance report follows the project's language (the browser-check section's conclusion and entries).
        m: M,
        runSession,
        gatherContext,
        // 报告路径相对 process.cwd()，先建目录再写（acceptReportPath 只拼相对路径）。
        // The report path is relative to process.cwd(); mkdir before the write (acceptReportPath only joins a relative path).
        writeReport: (path, text) => {
          const full = join(process.cwd(), path);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, text);
        },
        recordVerdict: (id, sha, verdict, report, humanMerge) => recordVerdict({ root: process.cwd() }, id, sha, verdict, report, humanMerge),
        recordAccepted: (id, sha) => recordAccepted({ root: process.cwd(), commentPr: (pid, body) => forge.commentPr(pid, body) }, id, sha),
        // 把结论发到 PR（#722，ADR 0017「打回」条：会话结束后由控制进程发，会话不拿 token）：revise 先
        // ensureLabel + addLabel 打 `sandcastle:accept-failed`，review 照 postDecided 的取法——配了 agentApp 且
        // forge 有 requestChangesAs（GitHub）就取 agent token 以 agent 身份发（ADR 0010），取不到 token 或发不
        // 出去（比如宿主机就是 PR 作者，GitHub 不让给自己的 PR 点 Request changes）退宿主机普通评论；merge 去掉
        // 标签（本来就可能不在，失败不警告）；human 以宿主机身份评论写明留给人和原因。打回带截图时（#754）先
        // 以宿主机身份另发截图评论（Request changes review 带不了附件）、review 正文末尾指向它，截图评论发不成
        // 只警告、review 照发，退宿主机普通评论时没发成的截图直接挂在那条评论上。正文统一 acceptPublishBody
        // （`<!--` 转义、`@mention` 中和、截断、附本地报告路径、首行机器标识——#733：带标识的评论不回流进验收
        // 上下文；human 的前缀句走 lead 参数，首行保持是标识）。每个平台操作各包 attempt、token 只在会话结束后由宿主机签（#706
        // 的约定），失败只警告——runAcceptOnce 的返回值和已验标记都不受影响。
        // Publishes the verdict to the PR (#722, ADR 0017's "send back" entry: the control process does it once the
        // session ended; the session never holds a token): a revise first ensureLabel + addLabel's
        // `sandcastle:accept-failed`, the review following postDecided's token sourcing — with agentApp configured
        // and a forge having requestChangesAs (GitHub) the agent token is minted and the review posted as the agent
        // (ADR 0010); an unavailable token or a failed post (e.g. the host being the PR author, whom GitHub forbids
        // from requesting changes on their own PR) falls back to a plain host comment; a merge removes the label (it
        // may well be absent — no warning on failure); a human comments as the host saying it's left for one and
        // why. On a send-back with shots a separate host-identity comment carries them first (#754, a Request
        // changes review can't carry attachments) and the review body points at it; a failed screenshot comment only
        // warns with the review still going out, and on the plain-host fallback unposted shots ride straight on that
        // comment. The body is acceptPublishBody throughout (`<!--` escaped, mentions neutralized, truncated, local
        // report path attached, headed by the machine mark — #733: marked comments never flow back into the
        // acceptance context; the human prefix sentence goes through the lead parameter, keeping the mark first).
        // Each platform call is wrapped in its own attempt and the token is minted by the host only after the
        // session ended (#706's agreement), failures only warn — runAcceptOnce's
        // return value and the accepted marker are unaffected.
        publish: async (p, verdict, report, reportPath, shots) => {
          const body = acceptPublishBody(report, reportPath);
          if (verdict === "merge") {
            // 同一 PR 的新 SHA 验收通过后去掉打回标签：标签不在是常态（从没打回过），失败不警告。
            // A re-accepted new SHA of the same PR drops the send-back label: its absence is the norm (never sent
            // back), so a failure needs no warning.
            attempt(() => forge.removeLabel(p.id, LABEL.acceptFailed));
            return;
          }
          if (verdict === "human") {
            // 留给人的前缀句走 lead 参数、不拼在正文前面（#733）：首行必须是机器标识，否则验收上下文排除带标识
            // 评论时会漏掉这条；revise 的 review / 退回宿主机的评论照用没有 lead 的同一个 body。merge / human
            // 不发截图（#754：截图只属于打回）。
            // The left-for-a-human prefix sentence goes through the lead parameter instead of being prepended
            // (#733): the first line must be the machine mark, or the context's marked-comment exclusion would
            // miss this one; the revise review / the fallback host comment keep the same lead-less body. Merge and
            // human post no shots (#754: shots belong to the send-back only).
            const humanBody = acceptPublishBody(report, reportPath, t("PR 验收结论：留给人——验收来源只出报告，合并与否由人判断，原因见下面的验收报告。", "PR acceptance verdict: left for a human — the acceptance source only reports; whether to merge is a human call, and the reason is in the acceptance report below."));
            const h = attempt(() => forge.commentPr(p.id, humanBody));
            if (!h.ok) console.warn(t(`  ⚠ PR #${p.id} 的验收留给人评论没发出去：${h.out}`, `  ⚠ PR #${p.id}: couldn't post the acceptance left-for-a-human comment: ${h.out}`));
            return;
          }
          // revise：先打标签（ensureLabel 已存在时抛错、attempt 忽略），再发 review。
          // revise: the label first (ensureLabel throws when it exists, ignored by attempt), then the review.
          attempt(() => forge.ensureLabel(LABEL.acceptFailed, "b60205", t("PR 验收没通过（打回），重验通过后去掉", "PR acceptance failed (sent back); removed once it passes again")));
          const l = attempt(() => forge.addLabel(p.id, LABEL.acceptFailed));
          if (!l.ok) console.warn(t(`  ⚠ PR #${p.id} 打不上 ${LABEL.acceptFailed}：${l.out}`, `  ⚠ PR #${p.id}: couldn't apply ${LABEL.acceptFailed}: ${l.out}`));
          const as = forge.requestChangesAs;
          let token: string | undefined;
          if (agentTokens && as) {
            try {
              token = await agentTokens.get();
            } catch (e) {
              // attempt 包不住 async，取 token 单独 try/catch；失败不发阻断，退宿主机身份。
              // attempt can't wrap async, so the token fetch gets its own try/catch; a failure falls back to the host identity.
              console.warn(t(
                `  ⚠ PR #${p.id} 取 agent token 失败，验收打回改用宿主机普通评论：${e instanceof Error ? e.message : e}`,
                `  ⚠ PR #${p.id}: minting the agent token failed, posting the send-back as a plain host comment instead: ${e instanceof Error ? e.message : e}`,
              ));
            }
          }
          // 截图评论先发（#754）：Request changes review 用 agent 身份发、带不了附件，有截图且以 agent 身份发
          // 时先以宿主机身份发截图评论（正文 acceptShotsBody，首行机器标识——不回流进验收上下文），发成功才在
          // review 正文末尾追加指向它的提示句（避免指向一条不存在的评论）；失败只警告，review 照发。截图过期
          // 打回时照发（shots 是会话交回的全部截图）。
          // The screenshot comment goes first (#754): a Request changes review posts as the agent and can't carry
          // attachments, so with shots and the agent identity available the screenshot comment goes out first under
          // the host identity (body acceptShotsBody, headed by the machine mark — never flowing back into the
          // acceptance context); the hint pointing at it is appended to the review body only when that comment
          // posted (never pointing at one that doesn't exist); a failure only warns and the review still goes out.
          // Stale screenshots still go out (shots are everything the session handed back).
          let reviewBody = body;
          let shotsPosted = false;
          if (token !== undefined && as && shots.length > 0) {
            const s = attempt(() => forge.commentPr(p.id, acceptShotsBody(shots), shots));
            if (s.ok) {
              shotsPosted = true;
              reviewBody = `${body}\n\n${acceptShotsHint()}`;
            } else {
              console.warn(t(`  ⚠ PR #${p.id} 的验收截图评论没发出去（${s.out}），截图改挂在打回评论上`, `  ⚠ PR #${p.id}: couldn't post the acceptance screenshot comment (${s.out}); the shots ride on the send-back comment instead`));
            }
          }
          if (token !== undefined && as) {
            const r = attempt(() => as(p.id, reviewBody, token));
            if (r.ok) return;
            console.warn(t(`  ⚠ PR #${p.id} 的 Request changes review 没发出去（${r.out}），改发宿主机普通评论`, `  ⚠ PR #${p.id}: couldn't post the Request changes review (${r.out}); posting a plain host comment instead`));
          }
          // 退宿主机普通评论：截图评论已发成功就不再挂附件（截图已经在那条评论里、正文也指向它）；没发成（没
          // token、发失败或没有截图）就把截图直接挂在这条评论上（GitHub 实现会把正文未引用的附件追加到末尾）。
          // The fallback plain host comment: with the screenshot comment posted, no attachments again (they already
          // sit in that comment and the body points at it); unposted (no token, a failed post or no shots) puts the
          // shots straight on this comment (the GitHub implementation appends attachments the body doesn't reference).
          const fallbackBody = shotsPosted ? reviewBody : body;
          const fallbackAttach = shotsPosted || shots.length === 0 ? undefined : shots;
          const c2 = attempt(() => forge.commentPr(p.id, fallbackBody, fallbackAttach));
          if (!c2.ok) console.warn(t(`  ⚠ PR #${p.id} 的验收打回评论没发出去：${c2.out}`, `  ⚠ PR #${p.id}: couldn't post the acceptance send-back comment: ${c2.out}`));
        },
      },
      c,
    );
    // conflict 交给补救（判断和异常都在 conflictRemedy 内部）：返回值不变，补救结果不影响验收结论。
    // The conflict goes to the remedy (the decision and exceptions live inside conflictRemedy): the return value is
    // unchanged, and the remedy's outcome never affects the acceptance verdict.
    if (outcome.kind === "conflict") await conflictRemedy(outcome.baseSha);
    // 验收通过后按条件自动合并（#662，ADR 0017）：只对 done 且状态文件里有本 SHA 的 merge 结论记录的候选做（#707 的记录
    // 是判定的输入；取不到就不合并不评论——结论发布已足够）。判定全部 fail-closed：prAutoMergeBlock 的条件
    // （autoMerge 开、结论 merge、依据齐全、humanMerge 是检查过的空数组）或受保护路径任一不满足就发一条
    // ACCEPT_PUBLISH_MARK 的留人评论、不合并；都过了再进 mergeWhenReady 过闸门（human-merge / main-broken /
    // 平台检查）后合并。合并在 acceptOne 里做（decided 第 4 条）：等 CI 期间验收空位照占——挡住其他 PR 的验收
    // 只是变慢，不改空位算法。
    // Auto-merge on conditions after a passing acceptance (#662, ADR 0017): only for done candidates whose merge
    // verdict for this SHA is on file (#707's record feeds the decision; without one, no merge and no comment — the
    // published verdict already says enough). Every decision is fail-closed: any unmet prAutoMergeBlock condition
    // (autoMerge on, verdict merge, basis complete, humanMerge a checked empty array) or a protected-path hit posts
    // one ACCEPT_PUBLISH_MARK hold comment and doesn't merge; past both, mergeWhenReady runs the gates
    // (human-merge / main-broken / platform checks) before merging. The merge happens here in acceptOne (decision
    // 4): the acceptance slot stays held while CI runs — slowing other PRs' acceptance down is all it costs, the
    // slot math is untouched.
    if (outcome.kind === "done") {
      const result = [...(readPrAcceptState(process.cwd()).prs[c.id]?.results ?? [])].reverse().find((r) => r.sha === c.headSha);
      // 只对 merge 结论做判定和留人评论：revise / human 的结论 #722 已经发布过（Request changes + accept-failed
      // 标签 / 「留给人」加报告），再发一条留人评论要么和打回意思相反、要么重复。prAutoMergeBlock 里判结论那条
      // 保留作防御；autoMerge: false 的原因评论只对 merge 结论发（decided 第 5 条）。
      // Only a merge verdict gets the decision and the hold comment: #722 already published revise / human verdicts
      // (Request changes + the accept-failed label / "left for a human" with the report), so another hold comment
      // would either contradict the rejection or repeat it. prAutoMergeBlock's verdict check stays as a defence; the
      // autoMerge: false reason comment goes out for merge verdicts only (decision 5).
      if (result?.verdict === "merge") {
        // 留人评论的导语：两种出口（条件不满足 / 闸门拦下）共用一条。
        // The hold comment's lead: shared by both exits (an unmet condition / a gate hold).
        const holdLead = t("PR 验收没有达到自动合并的条件，留给人处理，原因见下。", "The PR acceptance didn't meet the auto-merge conditions; left for a human, the reason follows.");
        // 依据（AC1）：关联议题任一有验收标准（ticketEstimate 的 criteria > 0）就算有；读议题抛错按没有（fail-closed）。
        // The basis (AC1): any linked ticket with acceptance criteria (ticketEstimate's criteria > 0) counts; a throw reading one counts as none (fail-closed).
        const hasTicketCriteria = c.closingIssues.some((n) => {
          try {
            return ticketEstimate(forge.issue(n).body).criteria > 0;
          } catch {
            return false;
          }
        });
        // 受保护路径（AC2，外部 PR 不带允许项）：改动清单取 PR 头提交相对 merge-base(base, head) 的 --name-only
        // （验收的临时合并已把 base 取回来；读不出传 undefined，protectedBlock 按命中处理，fail-closed）。
        // Protected paths (AC2, external PRs carry no allowlist): the changed list is the PR head's --name-only
        // diff against merge-base(base, head) (the acceptance's temp merge already fetched the base; an unreadable
        // list passes undefined and protectedBlock treats it as a hit, fail-closed).
        const diff = trySh("git", ["diff", "--no-ext-diff", "--no-color", "--no-renames", "--name-only", `${REMOTE}/${c.base}...${c.headSha}`]);
        const changed = diff.ok ? diff.out.split("\n").filter((f) => f !== "") : undefined;
        const block = prAutoMergeBlock({ autoMerge: project.prAcceptance.autoMerge, verdict: result.verdict, hasTicketCriteria, body: c.body, humanMerge: result.humanMerge }, M) ?? protectedBlock(changed, project.protectedPaths, M, []);
        if (block !== undefined) {
          // 留人评论首行必须是 ACCEPT_PUBLISH_MARK（#733，acceptPublishBody 拼上），否则回流进下次验收上下文；
          // 原因文本先过 knownSecrets 值脱敏，每次调用单独 attempt、失败只警告。
          // The hold comment's first line must be ACCEPT_PUBLISH_MARK (#733, acceptPublishBody prepends it), or it
          // flows back into the next acceptance's context; the reason text goes through the knownSecrets values
          // first, and every call wraps its own attempt, warning only on failure.
          const posted = attempt(() => forge.commentPr(c.id, acceptPublishBody(redactKnown(block), acceptReportPath(c.id, c.headSha), holdLead)));
          if (!posted.ok) console.warn(t(`  ⚠ PR #${c.id} 的自动合并留人评论没发出去：${posted.out}`, `  ⚠ PR #${c.id}: couldn't post the auto-merge hold comment: ${posted.out}`));
        } else {
          const deps: MergeFlowDeps = {
            // 合并前钉 head SHA（decided 第 2 条）：listAllOpenPrs 里找不到本 PR（含 forge 没实现这个方法）或
            // head 对不上都抛错，mergeWhenReady 的 attempt 接住——作者在验收后推的新提交不能被合进去，下一轮
            // 按新 SHA 重新验收；listAllOpenPrs 抛错同样不合并。
            // Pin the head SHA before merging (decision 2): the PR missing from listAllOpenPrs (a forge without the
            // method included) or a mismatched head throws and mergeWhenReady's attempt catches it — commits an
            // author pushed after acceptance must never be merged in; the next pass re-accepts the new head, and a
            // throwing listing doesn't merge either.
            forge: {
              ...forge,
              mergePr: (id, method) => {
                const row = forge.listAllOpenPrs?.().find((p) => p.id === id);
                if (row === undefined || row.headSha !== c.headSha) throw new Error(M.reasonPrHeadMoved);
                return forge.mergePr(id, method);
              },
            },
            mergeMethod: project.mergeMethod,
            mergeRequires: project.mergeRequires,
            M,
            baseRef: `${REMOTE}/${c.base}`,
            // 同上（#1425）：base 来自外部 PR，分支名不合法时 requiredCheckNames 抛错、这一轮算还在跑，到超时留 PR（fail-closed）。
            // As above (#1425): base comes from an external PR; an illegal branch name makes requiredCheckNames throw, the round counts as still running, and the PR is left at the timeout (fail-closed).
            baseBranch: c.base,
            // 验收会话没有可放开的宿主机锁语义（等 CI 期间空位照占，decided 第 4 条），两端都空操作。
            // The acceptance session has no host-lock semantics to release (the slot stays held while CI runs,
            // decision 4); both ends are no-ops.
            host: { release: () => {}, reacquire: async () => {} },
            // 全新的空集合，绝不能传全局 ciWaiting：验收空位由 acceptSlotsTaken 算，全局集合的加减会把 busy 算错。
            // A fresh empty set, never the global ciWaiting: the acceptance slot is counted by acceptSlotsTaken, and
            // adding to / deleting from the global set would mis-count busy.
            ciWaiting: new Set(),
            signalSlotFreed,
            // 留 PR 的出口都发同一条带 ACCEPT_PUBLISH_MARK 的评论（#733），原因先脱敏。
            // Every leave-PR exit posts the same ACCEPT_PUBLISH_MARK comment (#733), the reason redacted first.
            leaveForHuman: (reason) => {
              const posted = attempt(() => forge.commentPr(c.id, acceptPublishBody(redactKnown(reason), acceptReportPath(c.id, c.headSha), holdLead)));
              if (!posted.ok) console.warn(t(`  ⚠ PR #${c.id} 的自动合并留人评论没发出去：${posted.out}`, `  ⚠ PR #${c.id}: couldn't post the auto-merge hold comment: ${posted.out}`));
            },
            // 合并前查开着的 main-broken 议题（ADR 0007），只算挡本 PR 目标分支的（ADR 0016 按 c.base）；外部 PR
            // 不打 sandcastle:waiting-main（它不是议题，标签打不上去），列议题出错按有议题处理（fail-closed）。
            // Look up the open main-broken tickets before merging (ADR 0007), only the ones holding this PR's target
            // branch (ADR 0016, by c.base); external PRs get no sandcastle:waiting-main (they aren't tickets, the
            // label can't apply), and a listing error counts as a hold (fail-closed).
            mainBrokenHold: () => {
              const r = attempt(() => forge.listOpenIssues([LABEL.mainBroken]));
              if (!r.ok) return { error: r.out };
              const holding = mainBrokenHolding(r.value, c.base, BASE_BRANCH);
              const n = mainBrokenBlocker(holding, `pr-${c.id}`);
              if (n === undefined) return undefined;
              // 文案的 branch 用挡住它的那个 main-broken 议题自己的分支（branch: 标签），与 mergeDeps 同口径（#619）。
              // The copy's branch comes from the holding main-broken ticket's own branch (its branch: label), the same reading as mergeDeps (#619).
              const holder = holding.find((i) => i.number === n);
              const broken = holder === undefined ? undefined : mainBrokenTarget(holder, BASE_BRANCH);
              return { blocker: n, branch: broken !== undefined ? checkBranchArg(broken) : undefined };
            },
            // human-merge 闸门（AC2）：读 PR 和关联议题的实时标签，读失败 / 关联议题已关闭都 fail-closed 留人；
            // forge 没实现 prLabels 也算读失败（判定在 prHumanMergeHold，这里只接线）。
            // The human-merge gate (AC2): reads the PR's and the linked tickets' labels live; a failed read or a
            // closed linked ticket fails closed to a human, and a forge without prLabels counts as a failed read too
            // (the judgment lives in prHumanMergeHold, this only wires it).
            humanMergeHold: prHumanMergeHold({
              label: LABEL.humanMerge,
              closingIssues: c.closingIssues,
              openWithLabel: () => forge.listOpenIssues([LABEL.humanMerge]),
              issueState: (id) => forge.issueState(id),
              prLabels: forge.prLabels?.bind(forge, c.id),
              m: M,
            }),
          };
          const merged = await mergeWhenReady(
            {
              issueId: `pr-${c.id}`,
              pr: c.id,
              chainOk: true,
              brokenOut: "",
              // rebase 回调永远失败：验收流程不做 rebase 补救（不 force-push 外部分支，ADR 0017），冲突留给已有
              // 的冲突补救；mergePr 抛错后走到这里时原因写进留人评论。
              // The rebase callback always fails: the acceptance flow does no rebase rescue (no force-pushing an
              // external branch, ADR 0017) — conflicts go to the existing remedy; reached after a mergePr throw, the
              // reason lands in the hold comment.
              rebase: async () => ({ ok: false, reason: M.reasonPrNoRebase }),
            },
            deps,
          );
          if (merged === "merged") console.log(t(`  ● PR #${c.id} 验收通过，已自动合并（pr-${c.id}）`, `  ● PR #${c.id} passed acceptance and was auto-merged (pr-${c.id})`));
        }
      }
    }
    return outcome;
  } catch (e) {
    // 失败事件（#657 的口径：events.jsonl 只收失败事件，结论记在 pr-accept.json 的 results 里）。
    // The failure event (#657's convention: events.jsonl takes failure events only; verdicts live in pr-accept.json's results).
    recordIssueFailure(e, { issue: `pr-${c.id}`, phase: "accept" });
    throw e;
  }
}

/**
 * 接入新项目时的门槛基线（sandpipe baseline）：对 origin/main 跑一次完整门槛，只报告、不新建议题。
 * 通过时记为兜底完整测试的起点；失败说明门槛本身或 main 有问题，先修好再让 Sandcastle 做议题。
 * Gate baseline when onboarding a project (sandpipe baseline): run the full gate once on origin/main, report only, no tickets.
 * A pass becomes the starting point for fallback full runs; a failure means the gate itself or main is broken; fix it before letting Sandcastle work tickets.
 */
async function runBaseline(): Promise<boolean> {
  await gitRemoteOrThrow(["fetch", REMOTE, BASE_BRANCH]);
  const sha = sh("git", ["rev-parse", BASE_REF]);
  console.log(t(`门槛基线：在沙箱里对 ${BASE_REF}（${sha.slice(0, 8)}）跑一次完整门槛……`, `Gate baseline: running the full gate once against ${BASE_REF} (${sha.slice(0, 8)}) in a sandbox…`));
  const gate = await fullGateAt(sha);
  const flaky = gate.stdout.includes("GATE_FLAKY");
  console.log(`\n${gate.stdout.slice(-3000)}\n`);
  if (gate.exitCode !== 0) {
    console.log(
      t(
        "✗ 门槛基线没过：先修好 main 或 gate.script（见上面的输出），再让 Sandcastle 做议题。",
        "✗ Gate baseline failed: fix main or gate.script first (see the output above) before letting Sandcastle work tickets.",
      ),
    );
    return false;
  }
  // 只写 base 这一份计数、保留 branches（基线只对 baseBranch 跑）。 / Write only base's copy, keeping branches (the baseline runs against the baseBranch only).
  writeMainCheck(withBranchCheck(readMainCheck(), BASE_BRANCH, BASE_BRANCH, { lastPass: sha, selectedSince: 0 }));
  console.log(
    flaky
      ? t(
          "✓ 门槛基线通过，但有偶发失败（重跑才过）：把 GATE_FLAKY 那几个文件记下来，先修或在门槛里排除。",
          "✓ Gate baseline passed, but with flaky failures (passed on rerun): note the files listed by GATE_FLAKY and fix them first or exclude them from the gate.",
        )
      : t("✓ 门槛基线通过。", "✓ Gate baseline passed."),
  );
  return true;
}

/**
 * 对一个目标分支跑兜底完整测试（#603 起收 branch 参数）：base 用 BASE_REF，集成分支先 fetch 再取
 * `<remote>/<branch>` 的最新提交。失败开（或追加到）这个分支自己的 main-broken 议题——带 `branch:<分支名>` 标签，
 * 修复议题自动以它为目标（ADR 0016）；已有议题、去重都只在同分支内筛（sameBranchMainBroken）。
 * Run the fallback full suite against one target branch (takes branch since #603): base uses BASE_REF, an integration
 * branch is fetched first and its `<remote>/<branch>` tip taken. A failure opens (or appends to) that branch's own
 * main-broken ticket — labelled `branch:<name>` so fix tickets target it automatically (ADR 0016); both the
 * look-before-opening check and the dedup stay within the branch (sameBranchMainBroken).
 */
async function runMainFullCheck(branch: string) {
  if (branch !== BASE_BRANCH) await gitRemote(["fetch", REMOTE, branch]);
  const ref = branch === BASE_BRANCH ? BASE_REF : `${REMOTE}/${branch}`;
  const sha = sh("git", ["rev-parse", ref]);
  const short = sha.slice(0, 8);
  const name = checkName(branch);
  const counted = branchCheck(readMainCheck(), branch, BASE_BRANCH).selectedSince;
  console.log(
    t(
      `  🛡 ${name} 兜底完整测试排队：${short}（上次通过以来合并了 ${counted} 个按依赖选测试的议题）`,
      `  🛡 Fallback full run on ${name} queued: ${short} (${counted} dependency-selected tickets merged since the last pass)`,
    ),
  );
  // 门槛耗时行的显示名（#619）：集成分支写「`A` 兜底」，base 不传、仍是 #main（issueId 不变，文案逐字不变）。
  // The display name on the gate's ⏱ line (#619): an integration branch says "`A` fallback"; base passes nothing and
  // keeps #main (issueId unchanged, wording byte-identical).
  const who = branch === BASE_BRANCH ? undefined : t(`${name} 兜底`, `fallback on ${name}`);
  const gate = await fullGateAt(sha, ref, who);
  // 跑的期间又合并进来的议题留给下一次兜底。 / Tickets merged while this runs are left for the next fallback run.
  const now = readMainCheck();
  const mine = branchCheck(now, branch, BASE_BRANCH);
  const rest = Math.max(0, mine.selectedSince - counted);
  if (gate.exitCode === 0) {
    writeMainCheck(withBranchCheck(now, branch, BASE_BRANCH, { lastPass: sha, selectedSince: rest }));
    const flaky = gate.stdout.includes("GATE_FLAKY");
    console.log(t(`  🛡 ${name} 兜底完整测试通过：${short}${flaky ? "（有偶发失败，重跑通过）" : ""}`, `  🛡 Fallback full run on ${name} passed: ${short}${flaky ? " (flaky failures passed on rerun)" : ""}`));
    return;
  }
  writeMainCheck(withBranchCheck(now, branch, BASE_BRANCH, { lastPass: mine.lastPass, selectedSince: rest }));
  const commits = mine.lastPass
    ? trySh("git", ["log", "--oneline", `${mine.lastPass}..${sha}`]).out
    : `${M.mainBrokenNoHistory}\n${trySh("git", ["log", "--oneline", "-n", "20", sha]).out}`;
  const summary = `\`\`\`\n${gate.stdout.slice(-3000)}\n\`\`\``;
  const open = forge.listOpenIssues([LABEL.mainBroken]);
  // 只认这个分支自己的议题（base 的和别的分支的不算），取号最小的那个，不依赖 forge 返回的顺序。 / Only this
  // branch's own tickets count (base's and other branches' don't); take the lowest-numbered one, not whatever order
  // the forge returns.
  const existing = sameBranchMainBroken(open, branch, BASE_BRANCH).map((i) => i.number).sort((a, b) => a - b)[0];
  if (existing !== undefined) {
    forge.commentIssue(String(existing), M.mainBrokenAgain(short, summary, checkBranchArg(branch)));
    console.log(t(`  🛡 ${name} 兜底完整测试失败：${short}，已记在 #${existing}`, `  🛡 Fallback full run on ${name} failed: ${short}, recorded on #${existing}`));
    // 通知不 await（forge 调用是同步的），失败只警告（notify.ts）。 / Not awaited (forge calls are synchronous); failures only warn (notify.ts).
    void notifier({ event: "mainBroken", issue: String(existing), url: forge.issueUrl?.(String(existing)), reason: short });
    return;
  }
  attempt(() => forge.ensureLabel(LABEL.mainBroken, "d73a4a", M.mainBrokenLabelDesc));
  // GitHub 新建议题要求标签先存在：集成分支的 branch: 标签第一次用到时顺带建。 / GitHub requires a label to exist
  // before an issue can carry it: a branch's branch: label is created on first use.
  if (branch !== BASE_BRANCH) attempt(() => forge.ensureLabel(`branch:${branch}`, "1d76db", M.branchLabelDesc(branch)));
  const id = forge.createIssue({
    title: M.mainBrokenTitle(short, checkBranchArg(branch)),
    body: project.texts.mainBrokenIssueBody({ sha, summary, commits, ...(branch === BASE_BRANCH ? {} : { branch }) }),
    labels: [...(branch === BASE_BRANCH ? [] : [`branch:${branch}`]), LABEL.mainBroken, LABEL.picked, LABEL.readyForAgent],
  });
  // 两个进程同时判定这个分支坏了、各开了一个议题（#405、ADR 0014 决定 3A）：重新列一遍，关掉号大的、评论注明
  // 重复；号小的一定留下——两边算出的「要关的」集合一致（可能都去关同一个，失败只警告）。计数在各自本地
  // 文件里、不试图共享，靠事后去重收敛。日志和通知报留下的那个。去重只在同分支内做（#603）：别的分支的
  // main-broken 议题不是这个的重复。列议题失败就跳过去重：两个同分支的 main-broken 议题同时开着互不挡合并（ADR 0007）。
  // Both processes judged this branch broken and each opened a ticket (#405, ADR 0014 decision 3A): re-list, close the
  // higher-numbered ones with a duplicate note; the lowest always survives — both sides compute the same to-close set
  // (they may both close the same one; failures only warn). The counter lives in each machine's local file with no
  // sharing attempted; the post-open dedup converges instead. The log and the notification name the survivor. The
  // dedup stays within one branch (#603): another branch's main-broken ticket isn't a duplicate of this one. A listing
  // failure skips the dedup: two same-branch main-broken tickets open at once hold no merges (ADR 0007).
  const relist = attempt(() => forge.listOpenIssues([LABEL.mainBroken]));
  let keep = id;
  if (relist.ok) {
    const numbers = sameBranchMainBroken(relist.value, branch, BASE_BRANCH).map((i) => i.number);
    if (numbers.length) keep = String(Math.min(...numbers));
    for (const n of duplicatesToClose(numbers)) {
      const close = attempt(() => forge.closeIssue(String(n), M.duplicateOf(keep)));
      if (!close.ok) console.warn(t(`  ⚠ 关重复的 main-broken 议题 #${n} 失败：`, `  ⚠ Closing duplicate main-broken ticket #${n} failed: `) + close.out.slice(0, 200));
    }
  }
  console.log(t(`  🛡 ${name} 兜底完整测试失败：${short}，已新建议题 #${keep}`, `  🛡 Fallback full run on ${name} failed: ${short}, opened #${keep}`));
  // 通知不 await（forge 调用是同步的），失败只警告（notify.ts）。 / Not awaited (forge calls are synchronous); failures only warn (notify.ts).
  void notifier({ event: "mainBroken", issue: keep, url: forge.issueUrl?.(keep), reason: short });
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

/**
 * 宿主机上的 git 与平台标签操作串行做：调度（整理、prep、plan）和落地不交错，
 * 免得落地合并的同时清理删掉它的 worktree，或 prep 挂着的工作区被快进。build 在沙箱里跑，不占锁。
 * git and forge label operations on the host are serialized: scheduling (tidy, prep, plan) and landing don't interleave,
 * so cleanup can't delete a worktree while it's being landed and merged, and prep's mounted workspace isn't fast-forwarded under it. build runs in the sandbox without the lock.
 */
let hostTail: Promise<void> = Promise.resolve();
/** 排队拿锁（先来先得），返回释放函数。 / Queue for the lock (first come, first served); returns the release function. */
function acquireHost(): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const ready = hostTail;
  hostTail = ready.then(() => held);
  return ready.then(() => release);
}
/**
 * 持锁跑 fn。fn 拿到的 HostGap 能中途放开锁、之后再排队拿回：落地里的 rebase 补救要在沙箱里跑门槛（完整测试
 * 半小时以上，还可能排队），期间放开锁让调度照常开新议题（2026-11-24 #1165 的 rebase 让空位白等了约 40 分钟）。
 * Run fn holding the lock. The HostGap fn receives can release the lock midway and queue for it again later: rebase recovery during landing runs the gate in a sandbox (the full suite
 * takes half an hour or more, maybe queued), and releasing the lock meanwhile lets scheduling start new tickets as usual (on 2026-11-24 #1165's rebase left a slot idle for about 40 minutes).
 */
async function withHost<T>(fn: (gap: HostGap) => Promise<T>): Promise<T> {
  let release: (() => void) | null = await acquireHost();
  const gap: HostGap = {
    release: () => {
      release?.();
      release = null;
    },
    reacquire: async () => {
      if (!release) release = await acquireHost();
    },
  };
  try {
    return await fn(gap);
  } finally {
    gap.release();
  }
}

/**
 * 有议题做完、让出空位时叫醒主循环；主循环没在等时记下来，下次等的时候立刻返回。
 * Wake the main loop when a ticket finishes and frees its slot; if the loop isn't waiting, remember it so the next wait returns immediately.
 */
let notify: (() => void) | null = null;
let slotFreed = false;
function signalSlotFreed() {
  if (notify) notify();
  else slotFreed = true;
}
async function waitForSlotOrPoll(ms: number) {
  if (slotFreed) {
    slotFreed = false;
    return;
  }
  await new Promise<void>((resolve) => {
    const done = () => {
      notify = null;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, ms);
    notify = done;
  });
  slotFreed = false;
}

/**
 * #875 优雅退出：收到第一个信号（onInterrupt 的 drain.onStop）置位——不再开工新议题 / 恢复 merging、不再 prep、
 * 不再挑 PR 验收候选；主循环看到它就不再 schedule，等 running 里除 ciWaiting 外的议题清空后调 drained() 退出。
 * drainRecheck 给长等待的 sleepUntil 用：停领中立刻醒来，不等满一轮。
 * The #875 graceful stop: set by the first signal (onInterrupt's drain.onStop) — no new starts / merging resumes,
 * no more prep, no more PR-acceptance picks; once the main loop sees it, it stops scheduling and waits for every
 * ticket in running except ciWaiting to drain before calling drained(). drainRecheck feeds sleepUntil on long
 * waits: while draining it wakes at once instead of sitting out the round.
 */
let stopClaiming = false;
const drainRecheck = (): number => (stopClaiming ? Date.now() : Number.POSITIVE_INFINITY);
// 停领叫醒（#891）：onStop 时 abort，正在等额度的 sleepUntil（限流退避两处、prep 限额一处）立即返回。独立的
// signal、不复用 waitForSlotOrPoll 的 notify——notify 会被跑完的议题触发，限流退避故意不让跑完的议题提前唤醒
//（计数要比退避消耗得慢），只能被停领叫醒。
// The drain wake (#891): aborted by onStop, so sleepUntil calls waiting on quota (the two rate-limit backoffs and
// prep's limit) return at once. An independent signal, not waitForSlotOrPoll's notify — finished tickets fire
// notify, and the rate-limit backoff deliberately must not wake early on them (the count must burn slower than the
// backoff); only the drain stop may wake it.
const drainWake = new AbortController();

/**
 * 正在 build 或落地的议题。一个议题从开工到落地完一直占着空位：落地里的 rebase 补救也要跑门槛（跑门槛时放开宿主机锁，调度照常开另一个空位）。
 * Tickets being built or landed. A ticket holds its slot from start to the end of landing: rebase recovery during landing also runs the gate (with the host lock released, so scheduling can fill another slot).
 */
const running = new Map<string, Issue>();

/**
 * 在等 forge 检查的议题：仍在 running 里（不被重新开工、文件照样占着），但不算空位。
 * Tickets waiting for forge checks: still in running (not started again, their files still claimed), but not counted as slots.
 * 进出这里顺手把槽位状态写进交付状态快照（#1155 评审决定：ci-waiting 不占槽位、回来接着落地记回 working）——标记
 * 长在自标记的 Set 上（src/slot-state.ts 的 SlotMarkingSet，#1170 抽出），merge-flow（保护路径）照旧 add / delete
 * 就能写快照。写不进只警告，不影响调度。
 * Entering / leaving this set also writes the slot state into the delivery-state snapshot (#1155 review decision:
 * ci-waiting holds no slot, back to working once landing resumes) — the marking lives on the self-marking Set
 * (SlotMarkingSet in src/slot-state.ts, extracted in #1170), so merge-flow (a protected path) keeps calling
 * add / delete and the snapshot still gets written. Write failures only warn; scheduling is unaffected.
 */
const ciWaiting = new SlotMarkingSet(process.cwd());
/**
 * 占着空位的议题数：在 build / 落地的议题，加上开关打开且正在跑的 PR 验收会话占的一个（acceptSlotsTaken，#664、
 * ADR 0017「调度」：与交付抢资源时 PR 验收优先——验收在 plan 之前先占空位，占着时交付少开一个，MAX_PARALLEL=1 时验收
 * 在跑就不调度交付；开关关着恒为 0，空位算法和只数议题完全一样）。
 * Number of tickets holding a slot: those building / landing, plus the one held by a running PR-acceptance session
 * while the switch is on (acceptSlotsTaken, #664, ADR 0017 "scheduling": PR acceptance wins when it contends with
 * delivery — the acceptance takes its slot before plan, and while it holds one delivery starts one fewer; with MAX_PARALLEL=1 an
 * acceptance in flight schedules no delivery; with the switch off it is always 0, exactly the ticket count).
 */
const busy = () => running.size - ciWaiting.size + acceptSlotsTaken(project.prAcceptance.enabled, acceptRunning);

/**
 * 每个在跑的议题的取消控制器（S10c，#280，#213 定的请求文件机制、无 IPC）：CLI 的 cancel 写请求文件，扫描定时器
 * （scanCancelRequests）对上号后 abort 这个议题的 controller，build 的 timeoutScope 拿它当 parent——abort 只作用于
 * 沙箱里的 run / exec，已 fulfilled 进落地、resume 的议题不受影响（请求文件在议题让出空位后被下一次扫描删掉）。
 * One AbortController per running ticket (S10c, #280; the request-file mechanism decided in #213, no IPC): the CLI's
 * cancel writes a request file, the scan timer (scanCancelRequests) aborts the matching ticket's controller once
 * matched, and build's timeoutScope takes it as parent — an abort reaches only run / exec in the sandbox, never a
 * ticket already fulfilled into landing or resumed (the request file is deleted by a later scan once the ticket frees
 * its slot).
 */
const cancels = new Map<string, AbortController>();
/** 取消请求的扫描间隔（毫秒）。 / The cancel-request scan interval (ms). */
const CANCEL_SCAN_MS = 5000;

/**
 * 扫一次取消请求目录（S10c，#280 的控制进程侧，定时器每 5 秒调一次）：`cancel-<交付 ID>` 对上正在跑的议题（它本地
 * 状态里的 delivery）就 abort 它的 controller（请求文件留给 start 的取消分支删，那里还要收尾）；对不上任何在跑
 * 议题的直接删掉（交付已结束 / 议题让出了空位 / 状态丢了），免得以后误取消、也免得 CLI 一直回「已经取消」。目录不存在
 * 安静返回，其他异常只警告——扫描是观测性的，绝不让它影响主流程。
 * Scan the cancel-request directory once (the control-process side of S10c, #280, called by a timer every 5 s): a
 * `cancel-<delivery id>` matching a running ticket (the delivery in its local state) aborts that ticket's controller
 * (the request file is left for start's cancel branch to delete after its wrap-up); one matching no running ticket is
 * deleted outright (the delivery ended / the ticket freed its slot / the state was lost), so it can't mis-cancel later
 * and the CLI won't keep answering "already cancelled". A missing directory returns quietly; any other failure only
 * warns — the scan is observational and never steers the main flow.
 */
function scanCancelRequests(): void {
  let names: string[];
  try {
    names = readdirSync(join(process.cwd(), CANCEL_REQUESTS_DIR));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(t("  ⚠ 扫取消请求目录失败：", "  ⚠ Couldn't scan the cancel-request directory: ") + String(e));
    return;
  }
  for (const name of names) {
    if (!name.startsWith("cancel-")) continue;
    const id = name.slice("cancel-".length);
    try {
      const owner = [...running.keys()].find((ticket) => readDeliveryState(process.cwd(), ticket)?.delivery === id);
      if (owner !== undefined) cancels.get(owner)?.abort();
      else rmSync(join(process.cwd(), CANCEL_REQUESTS_DIR, name), { force: true });
    } catch (e) {
      console.warn(t(`  ⚠ 处理取消请求 ${name} 失败：`, `  ⚠ Couldn't process the cancel request ${name}: `) + String(e));
    }
  }
}

/**
 * 消费一次 retry / resume 请求（S10d，#281 的控制进程侧，主循环每轮在 plan 之前调一次）：`retry-` / `resume-<交付 ID>`
 * 对上某个议题的当前交付（listCurrentDeliveries）、且这个议题不在 running 里时，把 applyRequest 的结果写回本地状态再删
 * 请求文件——retry 开一次新尝试（saveDeliveryState 另存新尝试的历史，旧尝试的文件不动）、resume 清掉本地已取消的
 * 跳过，两路都留下 pending 等 startDelivery 认领（沿用尝试号、去掉字段）。在 running 里的先不动（下一轮再看：不能把
 * 正在跑的尝试脚下的状态换掉）；对不上任何当前交付、phase 已 ended（请求挂着挂着交付走完了）或状态已带 pending
 * （上一份请求已消费、还没开工，再应用一次会把尝试号加两回）的只删请求文件，免得一直挂着。目录不存在安静返回，
 * 其他异常只警告——和 scanCancelRequests 一样是观测性的，绝不影响主流程。不写 forge、不改标签（ADR 0009）。
 * Consume the retry / resume requests once (the control-process side of S10d, #281, called by the main loop before plan
 * each pass): a `retry-` / `resume-<delivery id>` matching some ticket's current delivery (listCurrentDeliveries) with
 * that ticket not in running writes applyRequest's result back to the local state and then deletes the request file —
 * a retry opens a new attempt (saveDeliveryState files the new attempt's history separately, the old attempt's file
 * untouched), a resume lifts the locally-cancelled skip, and both leave pending for startDelivery to claim (adopting
 * the attempt number and dropping the field). One whose ticket is in running is left for the next pass (never swap the
 * state underneath a running attempt); one matching no current delivery, whose phase already ended (the delivery
 * finished while the request sat there), or whose state already carries pending (a previous request was consumed but
 * not started; applying again would bump the attempt number twice) only gets its file deleted so it never just waits.
 * A missing directory returns quietly; any other failure only warns — observational, like scanCancelRequests, and it
 * never steers the main flow. No forge writes, no labels (ADR 0009).
 */
function consumeRequests(runningTickets: ReadonlySet<string>): void {
  let names: string[];
  try {
    names = readdirSync(join(process.cwd(), CANCEL_REQUESTS_DIR));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn(t("  ⚠ 扫请求目录失败：", "  ⚠ Couldn't scan the request directory: ") + String(e));
    return;
  }
  const current = listCurrentDeliveries(process.cwd());
  for (const name of names) {
    // 只认 retry- / resume-：cancel- 归 scanCancelRequests，其他文件不碰。 / retry- / resume- only: cancel- belongs to scanCancelRequests, other files untouched.
    let kind: "retry" | "resume";
    if (name.startsWith("retry-")) kind = "retry";
    else if (name.startsWith("resume-")) kind = "resume";
    else continue;
    const id = name.slice(`${kind}-`.length);
    try {
      const state = current.find((c) => c.delivery === id);
      // 在 running 里的先不动，下一轮再看。 / One in running is left alone for the next pass.
      if (state !== undefined && runningTickets.has(state.issue)) continue;
      if (state !== undefined && state.phase !== "ended" && state.pending === undefined) {
        saveDeliveryState(process.cwd(), applyRequest(kind, state));
        console.log(kind === "retry"
          ? t(`  ↻ #${state.issue} 已消费重试请求：交付 ${id} 下次开工开一次新尝试（旧尝试的记录保留）`, `  ↻ #${state.issue} retry request consumed: delivery ${id} opens a new attempt at the next start (the old attempt's records stay)`)
          : t(`  ↻ #${state.issue} 已消费恢复请求：交付 ${id} 下次开工按现有恢复路径继续（尝试号不变）`, `  ↻ #${state.issue} resume request consumed: delivery ${id} continues on the existing resume path at the next start (attempt number unchanged)`));
      }
      // 应用了的删请求文件；对不上 / ended / pending 的也删（见头注释），不留着一直挂。 / The applied one deletes its file; a mismatch / ended / pending one is deleted too (see the header) instead of waiting forever.
      rmSync(join(process.cwd(), CANCEL_REQUESTS_DIR, name), { force: true });
    } catch (e) {
      console.warn(t(`  ⚠ 处理${kind === "retry" ? "重试" : "恢复"}请求 ${name} 失败：`, `  ⚠ Couldn't process the ${kind} request ${name}: `) + String(e));
    }
  }
}

// 会话中途认证失效的状态（#62 之三）：置上后主循环把它并进每轮预检，暂停开新会话；build 的 untilAuthRecovered 重跑成功（onUp）或预检发现凭据换过 / 等满 30 分钟时清掉。
// State of a mid-session auth failure (#62 part 3): while set, the main loop folds it into the pass preflight, pausing new sessions; cleared when build's untilAuthRecovered reruns successfully (onUp) or the preflight sees the credentials replaced / the 30 minutes elapsed.
let agentAuthDown: { reason: string; fingerprint: string; since: number } | undefined;
// prep 撞上认证失效的逐个议题计数（#142 打回后的上限，和 build 共用 nextAuthHits）：凭据一直没换时同一个议题的 prep 最多撞 3 次，到上限按普通失败走、写 prepTried；prep 成功时删掉。
// Per-ticket count of prep auth-failure hits (the cap added after #142's review, sharing nextAuthHits with build): with the credentials never replaced, one ticket's prep hits at most 3 times, then takes the ordinary failure path and writes prepTried; deleted when prep succeeds.
const prepAuthHits = new Map<number, AuthHits>();
/** 预检问题里的原因行：固定文本加那一行原因，不带时间——带了时间去重会失效，每轮都重打一遍。 / The reason line for preflight problems: fixed text plus the reason line, no timestamp — a timestamp would break dedup and reprint every pass. */
const authReasonLine = (reason: string) => t(`会话撞上认证错误：${reason}`, `a session hit an authentication error: ${reason}`);
const authFixLine = () =>
  t("Claude 档案用 claude setup-token 生成新 token，填进 .sandcastle/.env；别家档案换 .env 里的 key。凭据换过或满 30 分钟后自动在原分支上重跑；一直没换的话撞满 3 次按失败处理（打 stuck）", "for Claude profiles, generate a new token with claude setup-token and put it in .sandcastle/.env; for other vendors, swap the key in .env. Sessions rerun on the same branch once the credentials change or after 30 minutes; with the credentials never replaced, 3 hits end in a failure (marked stuck)");
/**
 * 会话撞上认证失效：终端写明原因和处理方法，置标志让主循环暂停开新会话。不发通知（#62 定了凭据失效只写终端）。
 * A session hit an authentication failure: print the reason and the fix to the terminal, and set the flag that pauses new sessions in the main loop. No notification (decided in #62: dead credentials only go to the terminal).
 */
function onAuthDown(reason: string) {
  console.log(`  ⛔ ${authReasonLine(reason)}`);
  console.log(t(`     处理：${authFixLine()}`, `     Fix: ${authFixLine()}`));
  agentAuthDown = { reason, fingerprint: credentialsFingerprint(), since: Date.now() };
}

/**
 * 认证失效撞满 3 次、凭据一直没换（#142 打回后加的上限）：不再等，错误按普通失败抛出去走 stuck 出口（land 的 rejected 分支评论、发 stuck 通知）。
 * 清掉全局暂停标志，别的议题照常调度。通知走的是 stuck 那一路，不违背「凭据失效暂停期间不发通知」（#62）。
 * An auth failure exhausted its 3 hits with the credentials never replaced (cap added after #142's review): stop waiting; the error is rethrown as an ordinary failure into the stuck exit (land's rejected branch comments and sends the stuck notification).
 * The global pause flag is cleared so other tickets keep scheduling. The notification goes through the stuck channel, which doesn't break "no notifications while paused on dead credentials" (#62).
 */
function onAuthCapped() {
  console.log(t("  ⛔ 连续 3 次撞上认证失效、凭据未更换：不再等待，按失败处理（打 stuck）", "  ⛔ 3 consecutive auth failures with the credentials unchanged: giving up the wait and treating it as a failure (marked stuck)"));
  agentAuthDown = undefined;
}

/**
 * 一个议题独立跑完 build → 落地，做完就让出空位，不等同批的其他议题。
 * One ticket runs build → land on its own and frees its slot when done, without waiting for others in the same batch.
 */
function start(issue: Issue, resume = false, quiet = false): boolean {
  // #875 优雅退出：停领中不开工新议题、也不恢复 merging——放在认领之前，认领是有副作用的，停领后不能留下新认领。
  // The #875 graceful stop: nothing starts and no merging resumes while draining — placed ahead of the claim,
  // which has side effects we must not leave behind after the stop.
  if (stopClaiming) return false;
  // 开工前认领（#370、ADR 0014）：恢复 merging 的 resume 也一样要认领。被别人认领时返回 false，这个议题本轮不开工。
  // Claim before starting (#370, ADR 0014): resuming a merge claims too. Someone else's claim returns false and the ticket doesn't start this pass.
  if (!claimTicket(issue.id, quiet)) return false;
  running.set(issue.id, issue);
  // 开工即占槽位（#1155 评审决定）：resume 续跑补一笔 working（不经 startDelivery 的新开路径）；新开交付由
  // startDelivery 的 fresh()（自带 slotState: "working"）加 saveDeliveryState 写好，这里不再写——免得上一份还没
  // 收尾的记录（已取消的旧记录和它的历史副本）被盖成 working（#1170）。已取消或已结束的记录不写、写不进只警告
  // （ADR 0009），判定见 src/slot-state.ts 的 markSlotOnStart。
  // Working from the first claim (#1155 review decision): a resume tops up working (it never goes through
  // startDelivery's fresh path); a new delivery gets it from startDelivery's fresh() (born with slotState: "working")
  // plus saveDeliveryState, so nothing is written here — otherwise a leftover record that hasn't wrapped up yet (a
  // cancelled old record and its history copy) would be stamped working (#1170). Cancelled or ended records stay
  // untouched and write failures only warn (ADR 0009); see markSlotOnStart in src/slot-state.ts.
  markSlotOnStart(process.cwd(), issue.id, resume);
  // 取消控制器随议题建立（S10c，#280）：build 的 timeoutScope 拿它当 parent，scanCancelRequests 对上请求文件时 abort 它。
  // The cancel controller is created with the ticket (S10c, #280): build's timeoutScope takes it as parent, and scanCancelRequests aborts it once a request file matches.
  cancels.set(issue.id, new AbortController());
  void (async () => {
    // 撞上限额的议题等重置后在原分支上重跑，不打 stuck。接着等合并的议题（resume）不 build。
    // 认证失效（#62 之三）在最外层等：凭据换过或满 30 分钟后在原分支上重跑，限额等待和临时错误重试都在它里面；不算失败、不打 stuck。
    // 凭据一直没换时最多撞 3 次（含第一次，#142 打回后定的）：到上限不再等，按普通失败走 stuck（onAuthCapped 清掉暂停标志）。
    // Tickets that hit a usage limit rerun on the same branch after the reset, without being marked stuck. Tickets resuming a merge (resume) skip build.
    // An auth failure (#62 part 3) waits at the outermost layer: rerun on the same branch once the credentials change or after 30 minutes, with the limit wait and transient retries inside it; not a failure, no stuck.
    // With the credentials never replaced it hits at most 3 times (the first included; decided after #142's review): at the cap the wait ends and it takes the ordinary stuck exit (onAuthCapped clears the pause flag).
    const [outcome] = resume
      ? [undefined]
      : await Promise.allSettled([
          untilAuthRecovered(`#${issue.id}`, () => untilAfterLimit(`#${issue.id}`, () => retryTransient(`#${issue.id}`, () => build(issue), {
            // 临时错误每次重跑记一条 transient 事件（S09b，#274）：onRetry 只在真正等待并重跑时回调，认证失效和时长超限不会重跑、不记。
            // Each transient rerun records one transient event (S09b, #274): onRetry fires only when it truly waits and reruns — auth failures and time-limit hits never rerun and record nothing.
            onRetry: (n, e) => recordIssueFailure(e, { issue: issue.id, phase: "build", class: "transient", retry: n }),
            stop: () => cancels.get(issue.id)?.signal.aborted === true,
          }), () => pushIfAhead(issue), { comment: limitedComment(issue.id) }), {
            fingerprint: credentialsFingerprint,
            // 认证失效记一条 credential 事件（S09b，#274；#62 定了不发通知），onAuthDown 本身不改签名。 / The auth outage records one credential event (S09b, #274; #62 decided no notification); onAuthDown itself keeps its signature.
            onDown: (reason) => {
              recordAuthDown(issue.id, "build", reason);
              onAuthDown(reason);
            },
            onUp: () => {
              agentAuthDown = undefined;
            },
            onCap: onAuthCapped,
          }),
        ]);
    // 取消分支（S10c，#280）：cancel 请求文件已 abort 这个议题的 controller，build 的 reject 落在这里收尾——记一条
    // cancelled 事件、本地状态写 phaseResult "cancelled"（phase 保持原值）、删请求文件，然后直接 return：不走下面的
    // withHost / land，否则会进 landTicket 的 rejected 分支打 stuck、盖掉 cancelled（#213 定了取消不打 stuck、不写
    // forge）。只看 signal.aborted，不靠错误分类（abort 的 reject 可能被 Effect 包成 FiberFailure）。resume 的议题
    // （outcome 为 undefined）和已 fulfilled 进落地的议题不受影响，请求文件由扫描定时器在议题让出空位后删掉。
    // The cancel branch (S10c, #280): a cancel request file has aborted this ticket's controller and build's rejection
    // lands here for wrap-up — record one cancelled event, write phaseResult "cancelled" into the local state (phase
    // keeps its value), delete the request file, then return outright: never reach withHost / land below, which would
    // take landTicket's rejected branch, label stuck and overwrite cancelled (#213 decided a cancel neither labels
    // stuck nor writes the forge). Only signal.aborted counts, never error classification (an abort's rejection may be
    // wrapped by Effect as a FiberFailure). Resumed tickets (outcome undefined) and ones already fulfilled into landing
    // are unaffected; their request file is deleted by the scan timer once the ticket frees its slot.
    if (!resume && cancels.get(issue.id)?.signal.aborted && outcome?.status === "rejected") {
      const local = readDeliveryState(process.cwd(), issue.id);
      recordIssueFailure(outcome.reason, { issue: issue.id, phase: local?.phase ?? "build", class: "cancelled", reason: REASON.cancelCommand, state: local });
      if (local !== null) {
        saveDeliveryState(process.cwd(), { ...local, phaseResult: "cancelled" });
        // local 为 null（本轮没有本地状态）时不动文件，扫描会在议题让出空位后删掉。 / With local null (no local state this round) leave the file; the scan deletes it once the slot frees.
        rmSync(join(process.cwd(), CANCEL_REQUESTS_DIR, `cancel-${local.delivery}`), { force: true });
      }
      console.log(t(`  ⏹ #${issue.id} 已取消（cancel 命令），证据保留：分支、产物、日志（worktree 有未提交改动才留，干净的由库回收、下次从分支重建）`, `  ⏹ #${issue.id} cancelled (cancel command); evidence kept: branch, artifacts, logs (the worktree stays only with uncommitted changes; a clean one is reclaimed by the library and rebuilt from the branch next time)`));
      return;
    }
    // 落地在宿主机上做：用宿主机的 git / 平台凭据，沙箱没有写仓库的权限。
    // 每个议题单独兜底：一个议题落地出错（网络、人在运行中途合并或删了分支等）不让整个运行崩掉。
    // 撞 forge 限流（#868）不进兜底出口：untilForgeQuota 包在 withHost 外面，等待在宿主机锁之外进行（一个议题等
    // 额度不卡别的议题落地），按 pollIntervalMs 退避等恢复后从落地重跑；等待期间不记失败事件、不发通知、不打 stuck。
    // Landing happens on the host with the host's git / forge credentials; the sandbox has no write access to the repo.
    // Each ticket is guarded separately: one ticket's landing error (network, a human merging or deleting the branch mid-run, etc.) doesn't crash the whole run.
    // A forge rate limit (#868) never reaches the fallback exit: untilForgeQuota wraps around withHost so the wait runs outside the host lock (one ticket's quota wait doesn't hold up other tickets' landings), backing off by pollIntervalMs and rerunning from landing once the quota recovers; nothing is recorded as a failure, notified or labelled stuck while waiting.
    // 取消判定等待和 untilForgeQuota 共用：sleepUntil 每 60 秒醒一次查它，取消在 60 秒内生效、不用等满退避（最长 10 分钟）。
    // The cancel check shared by the wait and untilForgeQuota: sleepUntil wakes every 60 s to check it, so a cancel takes effect within 60 s instead of after the full backoff (up to 10 minutes).
    const landCancelled = () => cancels.get(issue.id)?.signal.aborted === true;
    try {
      await untilForgeQuota(t(`落地 #${issue.id}`, `landing #${issue.id}`), () => withHost(async (host) => {
        await retryTransient(t(`落地 #${issue.id}`, `landing #${issue.id}`), () => (outcome ? land(issue, outcome, host) : resumeLand(issue, host)), {
          // 落地的临时错误每次重跑同样记一条 transient 事件（S09b，#274）。 / Landing's transient reruns record one transient event each as well (S09b, #274).
          onRetry: (n, e) => recordIssueFailure(e, { issue: issue.id, phase: "land", class: "transient", retry: n }),
        });
      }), {
        // 等待按 60 秒分步睡（笔记本合盖计时器会停，sleepUntil 按墙上时间判断）。 / The wait sleeps in 60 s steps (timers stop while a laptop lid is closed; sleepUntil judges by wall-clock time).
        sleep: (ms) => sleepUntil(Date.now() + ms, () => (landCancelled() ? 0 : Infinity)),
        baseMs: POLL_INTERVAL_MS,
        cancelled: landCancelled,
        onWait: (_n, ms) => console.log(t(`  ◐ #${issue.id} 落地撞到 forge 限流（外部额度），等 ${Math.round(ms / 60_000)} 分钟后从落地继续`, `  ◐ #${issue.id} landing hit a forge rate limit (external quota); resuming from landing in ${Math.round(ms / 60_000)} min`)),
      });
    } catch (e) {
      // 取消（#868）：cancel 命令在等待期间或重跑前 abort 了这个议题，untilForgeQuota 抛出最后一次的限流错误——照
      // build 取消分支收尾：记一条 cancelled 事件（phase 写 land）、本地状态写 phaseResult、删请求文件、打 ⏹，
      // 然后 return：不打 stuck、不写评论（#213）；afterMainFix 恢复的议题摘 merging + waiting-main（#871，见下）。
      // Cancel (#868): a cancel command aborted this ticket during the wait or before a rerun, and untilForgeQuota threw the last rate-limit error — wrap up like build's cancel branch: record one cancelled event (phase "land"), write phaseResult into the local state, delete the request file, log ⏹, then return: no stuck label, no comment (#213); an afterMainFix resume drops merging + waiting-main (#871, below).
      if (cancels.get(issue.id)?.signal.aborted === true) {
        const local = readDeliveryState(process.cwd(), issue.id);
        recordIssueFailure(e, { issue: issue.id, phase: "land", class: "cancelled", reason: REASON.cancelCommand, state: local });
        // afterMainFix 恢复的议题（#871）：限流等待前 resumeMerging 重新打过 merging、保留了 waiting-main；取消就是离开了
        // 「只被 main-broken 挡住」的状态，摘掉 merging 和 waiting-main，否则重新实现后别的原因留下的 PR 会被
        // resumeWaitingMain 自动合并（fail-closed）。摘不掉只打警告。
        // An afterMainFix resume (#871): resumeMerging re-added merging and kept waiting-main before the quota wait; a
        // cancel leaves "held only by main-broken", so drop merging and waiting-main, or a PR later left for another
        // reason after a reimplementation would be auto-merged by resumeWaitingMain (fail-closed). A failed removal only warns.
        for (const label of labelsToRemoveOnQuotaCancel(LABEL, issue.afterMainFix === true)) {
          const r = attempt(() => forge.removeLabel(issue.id, label));
          if (!r.ok) console.warn(t(`  ⚠ 去掉 #${issue.id} 的 ${label} 失败：`, `  ⚠ Removing ${label} from #${issue.id} failed: `) + r.out.slice(0, 200));
        }
        if (local !== null) {
          saveDeliveryState(process.cwd(), { ...local, phaseResult: "cancelled" });
          // local 为 null（本轮没有本地状态）时不动文件，扫描会在议题让出空位后删掉。 / With local null (no local state this round) leave the file; the scan deletes it once the slot frees.
          rmSync(join(process.cwd(), CANCEL_REQUESTS_DIR, `cancel-${local.delivery}`), { force: true });
        }
        console.log(t(`  ⏹ #${issue.id} 已取消（cancel 命令），证据保留：分支、产物、日志（worktree 有未提交改动才留，干净的由库回收、下次从分支重建）`, `  ⏹ #${issue.id} cancelled (cancel command); evidence kept: branch, artifacts, logs (the worktree stays only with uncommitted changes; a clean one is reclaimed by the library and rebuilt from the branch next time)`));
        return;
      }
      // 落地兜底出口记一条失败事件（S09b，#274）：重跑次数用尽或不可重跑的错误在这里打 stuck、发 stuck 通知。
      // The landing fallback exit records one failure event (S09b, #274): attempts exhausted or not retriable, this exit labels stuck and sends the stuck notification.
      recordIssueFailure(e, { issue: issue.id, phase: "land", notify: "stuck" });
      logErrorDetail(ERROR_LOG, t(`#${issue.id} 落地`, `#${issue.id} landing`), e, appendFileSync);
      const reason = errorLine(e);
      console.error(t(`  ✗ #${issue.id} 落地出错：`, `  ✗ #${issue.id} landing failed: `) + reason);
      // 打 stuck 不让下次再做；本地分支保留，人看过后去掉 stuck 即可接着跑。
      // Marking stuck keeps it from being retried; the local branch is kept, and removing stuck after a human looks lets it continue.
      if (!issueClosed(issue.id)) {
        const labelled = attempt(() => forge.addLabel(issue.id, LABEL.stuck));
        // 这里不走 markStuck（直接打 stuck 的兜底出口）：标签打上了才发通知，通知本身不阻塞；action 给通用重来办法（#670）。
        // This is the fallback exit that labels stuck directly, not markStuck: notify only once the label is on; notifying never blocks; the action is the generic rerun note (#670).
        if (labelled.ok)
          void notifier({ event: "stuck", issue: issue.id, url: forge.issueUrl?.(issue.id), reason, action: stuckAction({ kind: "retry", stuckLabel: LABEL.stuck }, M) });
      }
      // rebase 后的门槛撞上依赖服务连不上（#54）：同样写明匹配到的那一行。 / The gate after a rebase hit an unreachable service (#54): name the matched line here too.
      const envDown = gateEnvReason(e);
      const body = envDown !== null ? M.gateEnvDown(envDown, LABEL.stuck) : M.landError(issue.branch, reason, LABEL.stuck);
      if (!issueClosed(issue.id)) attempt(() => forge.commentIssue(issue.id, body));
    }
  })()
    .catch((e) => {
      logErrorDetail(ERROR_LOG, `#${issue.id}`, e, appendFileSync);
      console.error(t(`  ✗ #${issue.id} 出错：`, `  ✗ #${issue.id} error: `) + errorLine(e));
    })
    .finally(() => {
      // 结束释放认领（#370、ADR 0014）：同步、不 await，在锁外执行也没问题（prep 持的宿主机锁这时已让出）。
      // Release the claim on the way out (#370, ADR 0014): synchronous, never awaited — safe even outside the host lock (prep's lock is already released by now).
      releaseTicket(issue.id);
      running.delete(issue.id);
      // 取消控制器随议题清掉（S10c，#280）：map 不留已结束议题的条目。 / Drop the cancel controller with the ticket (S10c, #280): the map keeps no entry for a finished ticket.
      cancels.delete(issue.id);
      console.log(t(`  ⇢ #${issue.id} 让出空位（还有 ${running.size} 个在做）`, `  ⇢ #${issue.id} freed its slot (${running.size} still running)`));
      signalSlotFreed();
    });
  // 认领成功即算开工：后面的 build / 落地都在上面的异步链里各自兜错，不会抛到这里。
  // A successful claim counts as started: build / landing above guard their own errors inside the async chain and never throw here.
  return true;
}

/**
 * 本次运行里 prep 过、但没打上 prepped 也没拆的议题，记 prep 结束时 issue 的 updatedAt 和当时正文里的
 * open blockers（#934）：轮询比原来按轮跑频繁得多，issue 没变就不再开 prep 会话；有人评论、改正文或
 * 改标签后再试，blocker 全关后也再试（判定见 prepAlreadyTried）。
 * Tickets prepped this run that got neither the prepped label nor a split, recording the issue's updatedAt at
 * prep's end plus the open blockers in the body then (#934): polling is far more frequent than the old per-pass
 * runs, so an unchanged issue isn't prepped again; a comment, body or label edit retries it, and so do blockers
 * that all closed (see prepAlreadyTried for the decision).
 */
const prepTried = new Map<number, PrepTriedEntry>();

/**
 * 本次运行里因 prep 出错被跳过的议题（#471，S2 压测）：prep 的 catch 落到普通错误出口时记入、正常返回时移除。
 * 这些议题没 stuck、没 blocker，仍在范围内；空转退出时若还有它们，结尾不说「全部完成」，改列议题号提示下次重试。
 * Tickets skipped by prep errors in this run (#471, the S2 load run): added when prep's catch falls to the ordinary-error
 * exit, removed on a normal return. They are neither stuck nor blocked and stay in scope; if any remain at the idle exit,
 * the ending lists them and notes the retry instead of claiming "All done".
 */
const prepErrored = new Set<number>();

/**
 * 本次运行里已合并 / 已认定关闭的议题号（#519）：`closes #n` 异步关议题时 forge 列表有滞后，不记的话刚合并的
 * 议题下一轮调度又被开工（白占一个空位、白跑一次 implement），同一轮的清理也修「知道议题关了、plan 还列它」的
 * 循环。模块级、活过多轮调度，不能放进 issueStates（每轮开头 clear）。只在内存、不落盘（ADR 0009）；只管
 * 本进程，别的控制进程靠 forge 状态兜底（ADR 0014）。逻辑在 src/closed-this-run.ts（有测试）。
 * Ticket numbers merged / confirmed closed during this run (#519): the forge's listing lags while `closes #n` closes
 * asynchronously; without this the just-merged ticket gets started again by the next pass (a wasted slot and implement
 * session), and the same-pass cleanup fixes the loop where cleanup knows a ticket is closed while plan still lists it.
 * Module-level so it survives every scheduling pass; it can't live in issueStates (cleared at the top of each pass).
 * Memory-only (ADR 0009) and per-process (ADR 0014): other control processes fall back to forge state. The logic lives
 * in src/closed-this-run.ts (tested there).
 */
const closedThisRun = createClosedThisRun();

/**
 * prep 撞限额的通知这次进程里发过没有：`prepLimitedUntil` 是 schedule() 的局部变量、每轮从 undefined 开始，
 * 不能拿它判断「从无到有」；撞限额后置 true，任一个议题的 prep 正常返回（限额已过）置回 false。重启后会再发一次，可以接受。
 * Whether the prep limit notification already went out in this process: prepLimitedUntil is local to schedule() and starts
 * from undefined every pass, so it can't tell "just became limited"; set to true on a hit, back to false once any prep returns
 * normally (the limit has passed). After a restart it sends again; acceptable.
 */
let prepLimitNotified = false;

// 已关闭议题清扫（closeFinishedParents 的 search 加 cleanupClosedIssues 的六个标签查询）上次执行的时刻（#867）：
// 每轮都查一遍太费限额，节流成每 30 分钟一次；模块级、不在下面每轮的缓存清空里清掉（重启后首轮照跑）。
// When the closed-ticket sweep (closeFinishedParents's search plus cleanupClosedIssues's six label queries) last ran (#867):
// querying every pass spends too much quota, so it is throttled to once per 30 minutes; module-level and never cleared by
// the per-pass cache resets below (the first pass after a restart runs it).
let lastClosedSweepAt: number | undefined;

// #844 后没有基线暂停：prep 的基线重置失败只跳过本轮 prep（prepBase.ok），plan 与主循环照常。
// No baseline pause after #844: a failed prep baseline reset skips only this pass's prep (prepBase.ok); plan and the
// main loop carry on.
// ready：plan 选出的可开工议题数（被空位截断——空位全满时是 0，controllerIdle 不把空位满算成空转，#1015）。
// ready: the tickets plan picked as startable (clipped by free slots — 0 when they're all full, so controllerIdle
// never counts a fully busy pass as idle, #1015).
type ScheduleResult = { started: number; ready: number; split: boolean; prepLimitedUntil?: number };

/**
 * 带 picked、在范围内（allowed），却因为 needs-triage 或 stuck 标签进不了 prep、也进不了 plan 的议题，打一行
 * 原因（#1393）：以前这两类在 toPrep 的 exclude 和 plan 的 candidates 里被静默滤掉，控制器空转时终端上
 * 什么都没有。pr-open 的票在等人审，不算被挡。同一张票同一原因只打一次（skipLog）；这一轮没出现的票从
 * 去重表里删掉，下次再出现重新打。picked 是这一轮带 picked 标签、过完范围过滤和 closedThisRun 的列表（只在真查了
 * 列表的轮次调）。
 * Logs a reason for picked, in-scope (allowed) tickets kept out of both prep and plan by the needs-triage or stuck
 * label (#1393): both used to drop out silently — from toPrep's exclude list and from plan's candidates — so an
 * idling controller printed nothing at all. A pr-open ticket awaits review and isn't held. One reason prints once per
 * ticket (skipLog); a ticket absent this pass leaves the dedupe table and prints again when it reappears. picked is
 * this pass's picked listing after the scope filters and closedThisRun (called only on passes that really listed).
 */
function noteLabelHolds(picked: ListedIssue[]): void {
  pruneSkips(skipSeen, new Set(picked.map((issue) => issue.number)));
  for (const issue of picked) {
    const hold = heldByLabel(issue.labels, LABEL);
    // 范围外的议题照旧不出声（#370、ADR 0014：不 prep、不评论，也不为它打日志）。
    // Out-of-scope tickets stay silent as before (#370, ADR 0014: no prep, no comment, and no log line either).
    if (hold === undefined || !allowed(issue.number)) continue;
    skipLog(issue.number, hold === "needsTriage" ? M.skipNeedsTriage(issue.number, LABEL.needsTriage) : M.skipStuck(issue.number, LABEL.stuck));
  }
}

/** 一次调度：整理 → prep → plan，把空位补满。在 withHost 里跑。 / One pass: tidy → prep → plan, filling the slots. Runs inside withHost. */
async function schedule(): Promise<ScheduleResult> {
  // 运行中途 podman 挂掉又恢复后，留下的 Exited 容器库不会再删：每次调度清一次本仓库已退出的容器（在跑的可能是正在用的沙箱，不碰）。
  // After podman dies mid-run and comes back, the library won't remove the Exited containers it left: clear this repo's exited containers every pass (running ones may be live sandboxes and are left alone).
  if (!project.customSandbox) reportOrphans(removeOrphanContainers(process.cwd(), true));
  await gitRemoteOrThrow(["fetch", REMOTE, BASE_BRANCH]); // 刚合并进远端 main 的代码 / code just merged into the remote main
  issueStates.clear();
  waitingOn.clear();
  blockerPrCache.clear();
  fetchedTargets.clear();
  // 列议题缓存也只在轮内有效（#872）：别的控制进程打的标签下一轮才看到，可接受（ADR 0014）。
  // The issue-list cache is pass-scoped too (#872): labels written by other control processes become visible next pass, acceptable (ADR 0014).
  issueListCache.clear();
  // prep 读源基线门（#844，取代 #832 的宿主机基线门）：fetch 后把 sandcastle/prep-base 硬重置到 BASE_REF，
  // prep 的沙箱经 branchStrategy=branch 挂它建的读源 worktree，不再挂宿主机工作区——宿主机在哪个分支、
  // 有没有未推送 / 未提交改动都不再影响开新议题，本地 main 也不被快进。重置失败时本轮跳过 prep 并打一次
  // ⏸ 警告（不退回挂宿主机，宁可少 prep 也不读错代码）；plan 不读代码（见 listIssues / plan），照常跑。
  // 重置在 withHost 锁内、prep 循环之前，天然和 prep 的读串行（prep 逐个串行跑在同一个 schedule 里）。
  // 已在跑的议题、恢复 merging、PR 验收、合并照常。
  // Prep's read-source baseline gate (#844, replacing #832's host baseline gate): after the fetch, sandcastle/prep-base
  // is hard-reset to BASE_REF and prep sandboxes mount the read-source worktree the library builds from it via
  // branchStrategy=branch instead of the host's working tree — the host's branch, unpushed or uncommitted changes no
  // longer gate new tickets, and local main is never fast-forwarded. A failed reset skips prep this pass with one
  // ⏸ warning (never falling back to mounting the host — fewer preps beat wrong code); plan reads no code (see
  // listIssues / plan) and carries on. The reset sits inside the withHost lock before the prep loop, so it is
  // naturally serialized with prep's reads (prep runs one ticket at a time inside this same schedule). Running
  // tickets, merging resumes, PR acceptance and merges are unaffected.
  const prepBase = resetPrepBase(PREP_BRANCH, BASE_REF);
  if (!prepBase.ok) console.warn(t(`  ⏸ ${prepBase.reason}：本轮暂停 prep，下一轮重试`, `  ⏸ ${prepBase.reason}: prep paused this pass, retrying next pass`));
  reopenRequestedRevisions();
  resumeWaitingMain();
  syncIntegrationBranches();
  // 已关闭议题清扫节流（#867）：拆分父议题自动关闭（一次 --search）和六个标签的残留查询每轮都跑太费限额，
  // 首轮照跑、之后至少隔 30 分钟；时间戳在执行之后才写（失败也写，一次查不到的残留等下次即可）。
  // 分支 / worktree 清理（cleanupClosedIssues 后半段）不节流，每轮照跑。
  // The closed-ticket sweep is throttled (#867): split-parent auto-close (one --search) and the six label queries spent
  // too much quota when run every pass — the first pass runs, afterwards at least 30 minutes apart; the timestamp is
  // written after executing (on failures too — a leftover missed once can wait for the next). Branch / worktree cleanup
  // (cleanupClosedIssues's second half) isn't throttled and runs every pass.
  const closedSweep = sweepDue(lastClosedSweepAt, Date.now());
  if (closedSweep) closeFinishedParents();
  // 先展开一次 SANDCASTLE_ONLY（#623）：上一轮 prep 拆出的子议题要先进 allowed，下面的 toPrep 才看得见它们。
  // Expand the SANDCASTLE_ONLY selection once first (#623): last pass's split children must enter allowed before toPrep below can see them.
  refreshOnly();
  await cleanupClosedIssues(closedSweep);
  if (closedSweep) lastClosedSweepAt = Date.now();
  try {
    project.beforeSchedule();
  } catch (e) {
    console.warn(t("  ⚠ 调度前的维护出错：", "  ⚠ Pre-scheduling maintenance failed: ") + String(e).slice(0, 300));
  }

  // Prep —— 串行，因为拆议题会改别的议题的 Blocked by。
  // 每次重新查询，所以上次拆出来的子议题（继承了 Sandcastle 标签）这里会被看到。
  // 有 open blocker 的议题脚本直接跳过，不开会话（prep agent 遇到这种议题也只会什么都不改就结束）；
  // 跳过的议题仍留在 toPrep 里，下面判断「这次拆出了新子议题」时不会把它当成新议题。
  // 撞上用量限额不在这里等（会占着宿主机锁，做完的议题落不了地）：停止这次 prep，交给主循环决定等多久。
  // 按编号从小到大：和 plan 的顺序一致，早建的议题（通常是后面议题的 blocker）先 prep、先开工。
  // Prep is serial, because splitting tickets changes other tickets' Blocked by.
  // Re-queried every pass, so children split off last time (which inherit the Sandcastle label) show up here.
  // Tickets with open blockers are skipped without a session (a prep agent would end without changing anything anyway);
  // skipped tickets stay in toPrep, so the "new children were split off" check below doesn't count them as new.
  // Usage limits aren't waited out here (that would hold the host lock and block finished tickets from landing): stop this prep and let the main loop decide how long to wait.
  // Ascending number order, matching plan: older tickets (usually blockers of later ones) are prepped and started first.
  // prep 基线没重置好（#844）时候选置空：下面的 prep 循环零次、一个议题都不会开工；循环本身不动，列表查询也不浪费。
  // With prep's baseline unset (#844) the candidate list is empty: the prep loop below runs zero times and starts
  // nothing; the loop stays as is and the listing isn't wasted either.
  // 带 picked 的全部议题（#1393）：同一轮同一组 include 标签只查一次 forge，toPrep 和 noteLabelHolds 的跳过说明
  // 共用这一份。基线没重置好（#844）时置空，不多查。
  // Every picked ticket (#1393): one forge query per include-label set per pass, shared by toPrep and noteLabelHolds's
  // skip lines. Empty when the baseline reset failed (#844), so nothing extra is queried.
  const picked = prepBase.ok ? listIssues([LABEL.picked]) : [];
  // 这一轮没查列表（prep 暂停）就没有可报的，去重表也不动：拿空列表去清表，下一轮恢复查询时每张被挡的票都会
  // 重打一遍。
  // No listing this pass (prep paused) means nothing to report, and the dedupe table is left alone: pruning it with
  // an empty list would make every held ticket print again once listing resumes.
  if (prepBase.ok) noteLabelHolds(picked);
  const toPrep = picked
    .filter((issue) => entersPrep(issue.labels, LABEL))
    .filter((issue) => allowed(issue.number))
    .sort(byUrgency);
  let prepLimitedUntil: number | undefined;
  const slots = MAX_PARALLEL - busy();
  for (const issue of toPrep) {
    // #875 优雅退出：停领中不再 prep 新议题（prep 会打 prepped、建沙箱，是调度要停的第一件事），剩下的等恢复调度再说。
    // The #875 graceful stop: no more prep while draining (prep labels prepped and creates sandboxes — the first thing a stop must halt); the rest waits for scheduling to resume.
    if (stopClaiming) break;
    // 当天合计上限（#152）：超限时不再 prep——prep 持着宿主机锁，在 runAgent 里睡到 0 点会卡住所有落地和合并。
    // 打一行说明就跳出循环：不调 runAgent、不打 stuck、不写 prepTried，下一轮由主循环预检挡住，过了本地 0 点自然恢复（代拍板选 A）。
    // Day total cap (#152): over it no more prep — prep holds the host lock, and sleeping to midnight inside runAgent would block every landing and merge.
    // Print a line and break out: no runAgent call, no stuck label, no prepTried entry; the main loop's preflight blocks next passes and it recovers on its own after local midnight (decision A).
    const day = dayCapHit();
    if (day !== undefined) {
      console.log(t(
        `  ⏸ 当天 token 合计已到上限：已用 ${formatK(day.used)} / 上限 ${formatK(day.limit)}，本轮不再 prep，本地 0 点后恢复`,
        `  ⏸ Today's token total is over the day cap: used ${formatK(day.used)} / cap ${formatK(day.limit)}; no more prep this pass, resuming after local midnight`,
      ));
      break;
    }
    // 已有够填满空位的可开工议题就先开工，剩下的议题等下次调度（有议题做完或轮询）再 prep。
    // 否则一下子建了二十多个议题时，要把它们逐个 prep 完（每个几分钟）才开工，空位空等一两个小时（2026-11-23）。
    // When there are already enough startable tickets to fill the slots, start them first and prep the rest next pass (when a ticket finishes or on the poll).
    // Otherwise, after twenty-odd tickets are created at once, every one would have to be prepped (minutes each) before any work starts, leaving slots idle for an hour or two (2026-11-23).
    if (slots > 0 && plan(new Set(running.keys()), slots, true).length >= slots) {
      console.log(t(`  已有 ${slots} 个可开工的议题，先开工；其余议题下次调度再 prep`, `  ${slots} ticket(s) ready to start, starting them first; the rest are prepped next pass`));
      break;
    }
    if (holdUntrusted(issue)) continue;
    const missing = missingBlockers(issue.body);
    if (missing.length > 0) {
      stuckOnMissing(issue, missing);
      continue;
    }
    const open = openBlockers(issue.body);
    if (open.length > 0) {
      waitingOn.set(issue.number, open);
      const blockers = open.map((n) => `#${n}`);
      console.log(t(`  跳过 prep #${issue.number}：blocker ${blockers.join("、")} 还没关`, `  Skipping prep #${issue.number}: blocker ${blockers.join(", ")} still open`));
      continue;
    }
    // 命中 prepTried 也打一行（#934）：blocker 关掉后记录里的 open blockers 和本轮对不上会重新 prep，
    // 真命中跳过时要是无声的，就只有这一行能说明为什么没 prep。
    // A prepTried hit logs a line too (#934): blockers closing after the entry make it re-prep, and when the
    // entry genuinely skips, this line is the only trace of why prep didn't run.
    if (prepAlreadyTried(prepTried.get(issue.number), issue.updatedAt, open)) {
      console.log(prepTriedSkipLine(issue.number));
      continue;
    }
    // 开工前认领（#370、ADR 0014）：被别人认领的议题本轮不 prep、也不写 prepTried（这个议题本进程没动过）。
    // 认领到下面 runAgent 之间不能再出现别的 continue，否则认领了不跑、白占一个。
    // Claim before prepping (#370, ADR 0014): a ticket claimed by someone else is neither prepped nor recorded in
    // prepTried this pass (this process never touched it). No other continue may appear between the claim and runAgent
    // below, or the ticket would be held without being worked on.
    if (!claimTicket(String(issue.number))) continue;
    console.log(`Prep #${issue.number}: ${issue.title}`);
    // prep 开工前的评论快照（#671）：结束后只认快照之外新出现的评论——prep 之前人留的意见不算它要人拍板的问题。
    // ForgeComment 没有时间字段，只能按条数分新旧（#671 的代拍板评论）。读失败记 undefined（没有快照，通知退回固定文案），
    // 也不能加 continue：认领和 runAgent 之间不许再出现（见上面那条注释）。
    // The comment snapshot from before prep started (#671): afterwards only comments newly appearing past the
    // snapshot count — opinions people left before prep aren't the question it left behind. ForgeComment has no
    // timestamp, so new and old are split by count (#671's decision comment). A failed read records undefined
    // (no snapshot; the notification falls back to the fixed wording), and no continue may appear here either:
    // none may sit between the claim and runAgent (see the comment above).
    const commentsBefore = attempt(() => forge.issueComments(String(issue.number)));
    // prep 前的正文快照（#883）：结束后据此判断 prep 有没有把正文写坏。必须现读——toPrep 里的 issue.body 可能
    // 是列议题时的旧值。读失败记 ok:false，结束后就不做检查（验收 3：不能 fail-closed，拍不到快照不阻塞 prep）。
    // 与 commentsBefore 一样不能加 continue：认领和 runAgent 之间不许再出现（ADR 0014）。
    // The body snapshot from before prep started (#883): afterwards it tells whether prep broke the body. It must be
    // read fresh — issue.body in toPrep may be stale from listing time. A failed read records ok:false and the check
    // is skipped afterwards (acceptance 3: not fail-closed — no snapshot must not block prep). Like commentsBefore,
    // no continue may appear here either (ADR 0014).
    const bodyBefore = attempt(() => forge.issue(String(issue.number)).body);
    // prep 撞上临时错误重跑用完时为真：跳过下面的 prepTried.set，下次调度再试（#471）。 / True when prep exhausted its transient retries: skip prepTried.set below so the next pass retries (#471).
    let keepUntried = false;
    try {
      // 丢弃的数组：prep 用量落地时从 usage.jsonl 读回（可能是上一次进程跑的）。 / Discarded array: prep usage is read back from usage.jsonl on landing (it may have run in an earlier process).
      // prep 会话同样是一个阶段（S03，#206）：sandcastle.run 收到中断后自己关掉它建的沙箱。
      // The prep session is one stage too (S03, #206): sandcastle.run closes the sandbox it created once aborted.
      // prep 也走 retryTransient（#471，S2 压测）：podman 短暂断连时 podman create 报「镜像不在本地」，不重跑就落到
      // 普通失败出口写 prepTried，本次运行里再也不 prep 这个议题。等待期间照旧持宿主机锁（本议题 decided 评论第 2 点）。
      // Prep goes through retryTransient too (#471, the S2 load run): during a brief podman disconnect podman create reports
      // "image not found locally"; without a rerun that falls to the ordinary-error exit writing prepTried, and this run
      // never preps the ticket again. The host lock is held while waiting (this ticket's decided comment, point 2).
      // git 准备命令的读配置竞争也原地重试（#857）：prep 走顶层 sandcastle.run、不经沙箱代理，用 retryGitSetup 包整段；
      // withStage 在里层每次尝试有自己的阶段超时，prep 没有取消信号，stop 用默认值，用完交给最外层 retryTransient 兜底。
      // The git-setup config-read race retries in place too (#857): prep goes through the top-level sandcastle.run and
      // bypasses the sandbox proxy, so retryGitSetup wraps the whole call; withStage sits inside so every retry gets its
      // own stage timeout, prep has no cancel signal so stop stays defaulted, and spent attempts fall to the outer retryTransient.
      await retryTransient(`prep #${issue.number}`, () => runAgent("prep", String(issue.number), `prep-${issue.number}`, [], (agent) => retryGitSetup(() => withStage(`prep-${issue.number}`, (signal) => mainDeps.run({
        signal,
        // 沙箱 env 同 sandboxFor({})（#573）：凭据清空（含通知 webhook 的 URL、agentApp 配好后的 GH_TOKEN、配了清单后被任一阶段排除的键，S05d2）、ECS 下的 GH_REPO 都一样——prep 的 agent 同样要 gh 定位仓库（不传 issue，行为与原来一字不差）。 / The sandbox env is sandboxFor({}) (#573): credential clearing (the notification webhook URL, GH_TOKEN with agentApp configured, keys excluded by any phase when the list is set, S05d2) and the ECS GH_REPO all match — prep's agent needs gh to locate the repository too (no issue passed, behavior verbatim as before).
        sandbox: sandboxFor({}),
        // prep 读源走专用基线分支（#844）：库在 sandcastle/prep-base 上建读源 worktree（每次 prep 前已重置到
        // BASE_REF，见 schedule 顶部的 prepBase），不再挂宿主机工作区；cwd 不传、保持项目根——.env、logs、
        // 镜像名都跟着 cwd 走，动了会连锁变化。prep 不提交，库在 run 结束时自己删 worktree（中断留下的
        // 残留由下轮 resetPrepBase 移除）；不 push，议题分支的清理只认 sandcastle/issue-*，不会碰这个分支。
        // Prep's read source is the dedicated baseline branch (#844): the library builds the read-source worktree on
        // sandcastle/prep-base (reset to BASE_REF before every prep — prepBase at the top of schedule) instead of
        // mounting the host's working tree; cwd stays unset at the project root — .env, logs and the image name all
        // follow it, and moving them would cascade. Prep commits nothing and the library removes its worktree when the
        // run ends (what an interruption leaves, the next pass's resetPrepBase removes); nothing is pushed, and ticket
        // branch cleanup only knows sandcastle/issue-* so this branch is never touched.
        branchStrategy: { type: "branch", branch: PREP_BRANCH, baseBranch: BASE_REF },
        timeouts: GIT_SETUP_TIMEOUTS,
        name: `prep-${issue.number}`,
        maxIterations: 1,
        idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_S,
        agent,
        promptFile: PROMPTS.prep,
        promptArgs: { TASK_ID: issue.number, REPREP_MARK, BASE: BASE_REF },
      })))), {
        // 临时错误每次重跑记一条 transient 事件（S09b，#274），写法同 build。 / Each transient rerun records one transient event (S09b, #274), same as build.
        onRetry: (n, e) => recordIssueFailure(e, { issue: String(issue.number), phase: "prep", class: "transient", retry: n }),
      });
      // 正常返回说明限额已过，下次再撞要重新通知。 / A normal return means the limit has passed; the next hit notifies again.
      prepLimitNotified = false;
      prepAuthHits.delete(issue.number);
      // prep 成功：这个议题不再算「被跳过」（可能在更早的调度轮里出过错，#471）。 / Prep succeeded: the ticket no longer counts as skipped (it may have errored in an earlier pass, #471).
      prepErrored.delete(issue.number);
      // 正文校验（#883）：prep 结束后把正文和开工前的快照比，变空或快照里的 `## ` 标题变少就判 prep 写坏了——
      // 恢复成快照（restoredBody 会保留拆议题新加的 Split into 一节）、留评论、去掉 prepped（prep agent 在沙箱里
      // 自己打的，宿主机代为纠正，ADR 0010）、置 keepUntried：恢复会改 updatedAt，不置的话下面的 prepTried.set
      // 会把恢复后的状态当成「议题没变化」，下一轮不再 prep。gh 一直失败时每轮都可能触发恢复，这是预期行为，不加上限。
      // 快照没拍到或结束后读不到正文时只警告一行、这一轮不做检查，照常往下走（验收 3：不能 fail-closed）。
      // 超时 / 出错的 catch 分支不做检查。这些调用都在 try 里，一律 attempt：抛进 catch 会把成功的 prep 记成失败
      // （照下面查 stuck 的注释）；写失败也只警告，议题保持 prepped 与否下一轮 prep 都会再做一遍同样的检查。
      // Body check (#883): after prep ends, compare the body with the snapshot taken before it started; an emptied
      // body or a snapshot heading's count dropping means prep broke it — restore the snapshot (restoredBody keeps a
      // freshly split-off Split into section), leave a comment, remove prepped (added by the prep agent in the
      // sandbox; the host corrects it on the agent's behalf, ADR 0010), and set keepUntried: the restore bumps
      // updatedAt, and without it prepTried.set below would read the restored state as "the ticket didn't change" and
      // never prep again. A gh that keeps failing triggers a restore every pass — expected, no cap added.
      // A missing snapshot or an unreadable body after the fact only warns once and skips the check this pass,
      // carrying on as usual (acceptance 3: not fail-closed). The timeout / error catch branches don't check. These
      // calls sit inside the try, so attempt only: a throw into the catch would record a finished prep as failed (same
      // as the stuck check below); a failed write warns too — prepped or not, next pass's prep reruns the same check.
      if (bodyBefore.ok) {
        const bodyAfter = attempt(() => forge.issue(String(issue.number)).body);
        if (!bodyAfter.ok)
          console.warn(t(`  ⚠ 读 #${issue.number} 的正文失败，这一轮不检查 prep 有没有写坏正文：`, `  ⚠ Reading #${issue.number}'s body failed; skipping the broken-body check this pass: `) + bodyAfter.out.slice(0, 200));
        else if (prepBrokeBody(bodyBefore.value, bodyAfter.value)) {
          const lost = lostHeadings(bodyBefore.value, bodyAfter.value);
          // 上一轮刚发过恢复评论（开工前的评论快照里最后一条可信评论以恢复标记开头）就不再重复发（评审 #883）：
          // gh 一直失败时每轮都触发恢复，同一条评论会一轮叠一条。正文照常恢复、prepped 照常去掉，只是省掉重复
          // 的那条；快照读不到或查作者权限抛错按「没发过」处理照发。isTrustedAuthor 会抛，attempt 包住（理由同上）。
          // Skip the comment when the last pass just left one (the snapshot's last trusted comment starts with the
          // restore mark) (review of #883): a gh that keeps failing triggers a restore every pass, stacking the same
          // comment one per pass. The body is still restored and prepped removed, only the duplicate is skipped; an
          // unreadable snapshot or a throw from the permission lookup counts as "not posted" and posts. isTrustedAuthor
          // can throw, hence the attempt (same reasoning as above).
          const notified = attempt(() =>
            commentsBefore.ok && commentsBefore.value.filter((c) => isTrustedAuthor(c.author)).at(-1)?.body.startsWith(PREP_BODY_RESTORED_MARK) === true,
          );
          for (const w of [
            attempt(() => forge.editIssueBody(String(issue.number), restoredBody(bodyBefore.value, bodyAfter.value))),
            ...(notified.ok && notified.value ? [] : [attempt(() => forge.commentIssue(String(issue.number), `${PREP_BODY_RESTORED_MARK}\n${M.prepBodyRestored(lost, LABEL.prepped)}`))]),
            attempt(() => forge.removeLabel(String(issue.number), LABEL.prepped)),
          ])
            if (!w.ok) console.warn(t(`  ⚠ 恢复 #${issue.number} 的正文有一步失败：`, `  ⚠ One step of restoring #${issue.number}'s body failed: `) + w.out.slice(0, 200));
          keepUntried = true;
          console.warn(t(
            `  ⚠ #${issue.number} 的正文被 prep 写坏（${lost.length === 0 ? "变空" : `丢了 ${lost.map((h) => `## ${h}`).join("、")}`}），已恢复成 prep 前的快照并去掉 ${LABEL.prepped}，下一轮重新 prep`,
            `  ⚠ #${issue.number}'s body was broken by prep (${lost.length === 0 ? "emptied" : `lost ${lost.map((h) => `## ${h}`).join(", ")}`}); restored from the pre-prep snapshot with ${LABEL.prepped} removed, prepped again next pass`,
          ));
        }
      } else
        console.warn(t(`  ⚠ 拍 #${issue.number} 的正文快照失败，这一轮不检查 prep 有没有写坏正文：`, `  ⚠ Snapshotting #${issue.number}'s body failed; skipping the broken-body check this pass: `) + bodyBefore.out.slice(0, 200));
      // prep 会话在沙箱里打的 stuck 宿主机看不到，结束后查一次标签补发通知（#133）；prep 前这个议题一定没带 stuck（toPrep 已排除）。
      // A stuck label the prep session added in the sandbox is invisible to the host; check the label once after it ends and notify (#133). Before prep the ticket never carries stuck (toPrep excludes it).
      const s = attempt(() => forge.listOpenIssues([LABEL.stuck]).some((i) => i.number === issue.number));
      if (s.ok && s.value) {
        // 卡住了就把 prep 新留的问题原文放进「需要你做」（#671）：结束后另读一次评论，快照之外新增的才认
        // （宿主机身份读不到就只认 agent 身份，写法照 decidedBodies）；脱敏 / 转义 / 截断在 notify 和 redact 里做。
        // 读评论发生在 try 里，一律用 attempt：抛进下面的 catch 会把成功结束的 prep 当失败记 prepErrored / prepTried。
        // Stuck: put the question prep newly left into "what you need to do" (#671): the comments are read again
        // afterwards, and only those past the snapshot count (without the host identity only the agent's does, as
        // with decidedBodies); redaction / escaping / clipping happen in notify and redact. These reads sit inside
        // the try, so attempt only: a throw into the catch below would record a finished prep as failed in
        // prepErrored / prepTried.
        const after = attempt(() => forge.issueComments(String(issue.number)));
        const viewer = attempt(() => forge.viewerLogin());
        const question = commentsBefore.ok && after.ok
          ? prepStuckQuestion(commentsBefore.value, after.value, [...(viewer.ok ? [viewer.value] : []), ...agentLogins])
          : undefined;
        void notifier({
          event: "stuck",
          issue: String(issue.number),
          url: forge.issueUrl?.(String(issue.number)),
          reason: M.notifyPrepStuck,
          ...(question !== undefined ? { action: M.notifyPrepStuckAction(question, LABEL.stuck) } : {}),
        });
      } else if (!s.ok) console.warn(t(`  ⚠ 查 #${issue.number} 有没有打上 ${LABEL.stuck} 失败：`, `  ⚠ Checking whether #${issue.number} got ${LABEL.stuck} failed: `) + s.out.slice(0, 200));
    } catch (e) {
      // 单个议题花费上限（#151）：prep 会话没开成（runAgent 开会话之前抛的 BudgetExceeded）。议题停下——markStuck 评论写明
      // 已用和上限、发 stuck 通知——但不走下面的错误出口：照常落到 prepTried.set，本轮不再重跑这个议题。
      // Per-ticket spend cap (#151): the prep session never started (a BudgetExceeded thrown by runAgent before a session opens). The ticket is stopped —
      // markStuck comments the spend and the cap and sends the stuck notification — without taking the error exit below: it still falls through to prepTried.set, so this pass doesn't retry the ticket.
      if (e instanceof BudgetExceeded) {
        // 花费超限记一条事件（S09b，#274）：classifyFailure 自动归 resource；随后的 markStuck 传 null，一条失败只记一条。
        // The spend cap records one event (S09b, #274): classifyFailure classes it resource; the markStuck below then passes null — one failure, one event.
        recordIssueFailure(e, { issue: String(issue.number), phase: "prep", notify: "stuck" });
        markStuck(String(issue.number), M.ticketBudget(formatK(e.used), formatK(e.limit), LABEL.stuck), null);
        console.log(t(`  ✋ prep #${issue.number} 花费超限，打 ${LABEL.stuck}`, `  ✋ prep #${issue.number} is over its spend cap; labelled ${LABEL.stuck}`));
        // 打了 stuck 就不再算「被跳过等下次重试」（可能早先轮次出过错记着，#471）。 / Stuck means no longer "skipped, retried next run" (an earlier pass may have recorded it, #471).
        prepErrored.delete(issue.number);
      } else if (e instanceof RunTimeout) {
        // 阶段时长超限（S03，#206）：同样停下这个议题，评论写明哪个阶段、限多少秒。 / Stage time limit hit (S03, #206): stop the ticket the same way, the comment naming the stage and the limit.
        // 时长超限同样先记事件再 markStuck（null），类别自动归 resource。 / A time-limit hit records its event first too, then markStuck (null); the class lands resource automatically.
        recordIssueFailure(e, { issue: String(issue.number), phase: "prep", notify: "stuck" });
        logErrorDetail(ERROR_LOG, `prep #${issue.number}`, e, appendFileSync);
        markStuck(String(issue.number), M.runTimeout(e.message, LABEL.stuck), null);
        console.log(t(`  ✋ prep #${issue.number} ${e.message}，打 ${LABEL.stuck}`, `  ✋ prep #${issue.number} ${e.message}; labelled ${LABEL.stuck}`));
        prepErrored.delete(issue.number);
      } else {
        const limit = limitWait(e);
        if (limit) {
          // 限额事件不在这里记（#636）：prep 也走 runAgent，真撞已在 onLimited 里按档案记过一条；在这里再记会重复，
          // 而且按 limits.json 记录跳过（fromRecord）也会被记成撞限额。
          // No limit event here (#636): prep goes through runAgent too, and a fresh hit already recorded one per profile
          // in onLimited; recording here too would duplicate it — and count a skip by limits.json records (fromRecord) as a hit.
          const until = new Date(limit.until).toLocaleString();
          // 按 limits.json 的记录跳过（#635）时换措辞、给清除命令；真撞限额的措辞不变。
          // Skipped by limits.json records (#635): a different message with the clear command; a fresh hit keeps its message.
          if (e instanceof AllProfilesLimited && e.fromRecord) console.log(recordSkipLine(`prep #${issue.number}`, e));
          else console.log(t(`  ⏸ prep #${issue.number} 撞上用量限额，${limit.why}${until} 前不再 prep`, `  ⏸ prep #${issue.number} hit the usage limit; ${limit.why}no more prep until ${until}`));
          prepLimitedUntil = limit.until;
          if (!prepLimitNotified) {
            void notifier({ event: "limited", issue: String(issue.number), url: forge.issueUrl?.(String(issue.number)), reason: M.notifyPrepLimited(until) });
            prepLimitNotified = true;
          }
          break;
        }
        // 认证失效（#62 之三）：环境类错误，不算失败——置标志（主循环暂停开新会话）后 break，跳过下面的 prepTried.set，凭据好了下次调度重新 prep。
        // An auth failure (#62 part 3): an environment-style error, not a failure — set the flag (the main loop pauses new sessions) and break, skipping prepTried.set below so prep reruns next pass once the credentials work.
        // 凭据一直没换时最多撞 3 次（含第一次）：到上限清掉暂停标志、删掉计数，落到下面的普通失败出口（记错误、写 prepTried），不再每 30 分钟重跑卡住整条运行。
        // With the credentials never replaced it hits at most 3 times (the first included): at the cap, clear the pause flag and the count and fall through to the ordinary failure exit below (log the error, write prepTried) instead of rerunning every 30 minutes and hanging the whole run.
        const auth = agentAuthReason(e);
        if (auth !== null) {
          const hits = nextAuthHits(prepAuthHits.get(issue.number), credentialsFingerprint());
          if (!authHitCapped(hits)) {
            prepAuthHits.set(issue.number, hits);
            // 认证失效记一条 credential 事件（S09b，#274；#62 定了不发通知），onAuthDown 本身不改签名。 / The auth outage records one credential event (S09b, #274; #62 decided no notification); onAuthDown itself keeps its signature.
            recordAuthDown(String(issue.number), "prep", auth);
            onAuthDown(auth);
            break;
          }
          prepAuthHits.delete(issue.number);
          onAuthCapped();
        }
        // 普通错误记一条不带 notify 的事件（S09b，#274）：类别交 classifyFailure（撞满 3 次落下来的认证错误自动归 credential）。
        // An ordinary error records one event without a notify (S09b, #274): classifyFailure picks the class (an auth error that fell through at the cap lands credential automatically).
        recordIssueFailure(e, { issue: String(issue.number), phase: "prep" });
        logErrorDetail(ERROR_LOG, `prep #${issue.number}`, e, appendFileSync);
        console.error(t(`  ✗ prep #${issue.number} 出错：`, `  ✗ prep #${issue.number} error: `) + errorLine(e) + t(`（详情见 ${ERROR_LOG}）`, ` (details in ${ERROR_LOG})`));
        // 议题还在范围内（没 stuck、没 blocker）：记下来，结尾若仍剩这些议题就不说「全部完成」（#471）。 / The ticket is still in scope (not stuck, unblocked): remember it, and the ending won't claim "All done" while any remain (#471).
        prepErrored.add(issue.number);
        // 临时错误重跑用完（真缺镜像除外，decided 评论第 1 点）：不写 prepTried，下次调度再试这个议题（#471）。
        // Transient retries exhausted (a truly missing image excepted, decided comment point 1): no prepTried entry, the next pass tries the ticket again (#471).
        if (prepKeepsUntried(e)) keepUntried = true;
      }
    } finally {
      // prep 结束释放认领（#370、ADR 0014）：放 finally 才能覆盖所有出口——正常结束、拆议题、stuck（花费 / 时长超限）、
      // 限额 break、认证失效 break 和普通错误，都先释放再离开。放在 endorseSplitChildren 之前：背书抛错也不把认领带出去。
      // Release the claim when prep ends (#370, ADR 0014): only a finally covers every exit — normal end, splitting,
      // stuck (spend / time cap), the limit break, the auth break and ordinary errors all release before leaving.
      // Before endorseSplitChildren so an endorsement error can't carry the claim out of the loop.
      releaseTicket(String(issue.number));
      // prep 会话结束后给拆出的子议题背书（#198，endorseSplitChildren）。放 finally 而不是 catch 之后：
      // catch 里撞用量限额和认证失效的两个分支会 break，跳过循环体后面的代码，这时子议题可能已经开好，
      // 背书就漏了；finally 在 break 之前执行。
      // Endorse the split children once the prep session ends (#198, endorseSplitChildren). In a finally rather
      // than after the catch: the usage-limit and auth branches inside catch break out, skipping the rest of the
      // loop body while the children may already exist, and the endorsement would be missed; finally runs before the break.
      endorseSplitChildren(issue.number);
      // prep 拆出的子议题继承父议题里程碑（#962，#958 拆出 2/2）：紧接子议题背书之后。## Parent 指回本议题、自己没有
      // 里程碑的 open 子议题补上本议题的里程碑，已有里程碑的不动；任何一步失败只警告，不挡调度。不塞进
      // endorseSplitChildren：它没配 agentLogin 时直接 return，而补里程碑跟 agentLogin 无关。
      // Split children inherit the parent's milestone (#962, split 2/2 of #958), right after the endorsement.
      // Open children whose `## Parent` points back to this ticket and that carry no milestone of their own get
      // this ticket's milestone, children with one stay untouched; every step only warns, never holds scheduling.
      // Not folded into endorseSplitChildren: that returns early without an agentLogin, while milestone
      // inheritance doesn't depend on one.
      inheritSplitMilestones(forge, issue.number);
      // prep 的 agent 在沙箱里用 gh 直接打 prepped / human-merge、建子议题，不经过本进程的 forge，invalidatingForge
      // 看不到：prep 会话结束（成功或失败都要，finally 覆盖全部出口）清一次列议题缓存，prep → plan 才不会漏刚
      // 准备好的议题（#393、#872）。
      // Prep's agent labels prepped / human-merge and creates child tickets with gh directly in the sandbox, bypassing
      // this process's forge — invalidatingForge can't see it: clear the issue-list cache when a prep session ends
      // (success or failure alike; the finally covers every exit) so prep → plan doesn't miss freshly prepped tickets (#393, #872).
      issueListCache.clear();
    }
    const after = attempt(() => forge.issueUpdatedAt(String(issue.number)));
    // keepUntried（临时错误重跑用完）时跳过：写了就会「议题没变化不再 prep」，断连恢复后这个议题也回不来（#471）。
    // Skipped when keepUntried (transient retries exhausted): an entry would mean "the ticket didn't change, don't prep again", and the ticket would stay dead even after the disconnect heals (#471).
    if (after.ok && !keepUntried) {
      // 记录里还要存 prep 后正文里的 open blockers（#934）：prep 可能给本议题写了 Blocked by，之后 blocker
      // 全关时凭这条记录重新 prep，而不是被「议题没变」静默跳过。正文现读一次；读不到记 []，退回只看
      // updatedAt 的老行为，不会变差。
      // The entry also stores the open blockers in the body after prep (#934): prep may have written a Blocked by
      // onto this ticket, and once those blockers all close the entry re-preps it instead of silently skipping as
      // "unchanged". The body is read fresh; on failure record [] — back to the updatedAt-only behavior, no worse.
      const body = attempt(() => forge.issue(String(issue.number)).body);
      prepTried.set(issue.number, { updatedAt: after.value, openBlockers: body.ok ? openBlockers(body.value) : [] });
    }
  }

  // prep 循环后再展开一次（#623）：刚拆出的子议题（父议题正文这轮才有 Split into）要立即进 allowed，下面
  // issues 为空时的 newlySplit 列议题才认得到它们、返回 split: true 让主循环马上再排一轮，而不是空转等轮询。
  // Expand once more after the prep loop (#623): freshly split children (the parent's body only got its Split into
  // this pass) must enter allowed at once, so the newlySplit listing below (in the no-issues branch) sees them and
  // returns split: true for the main loop to reschedule immediately instead of idling to the next poll.
  refreshOnly();

  // 上次运行在等检查 / 合并时中断的议题：接着等，不重新实现（见 resumeMerging）。带 waiting-main 的是
  // main-broken 修好后的恢复（resumeWaitingMain 刚打过 merging、去过 pr-open，或上次恢复没做完、去标签前被中断，#119），走强制 rebase。
  // Tickets interrupted last run while waiting for checks / merging: resume that, without reimplementing (see resumeMerging).
  // One carrying waiting-main is a resume after main-broken was fixed (resumeWaitingMain just added merging and removed
  // pr-open, or the previous resume was interrupted before the label came off, #119); it takes the forced-rebase path.
  for (const issue of listIssues([LABEL.picked, LABEL.merging], [LABEL.prOpen, LABEL.stuck]).sort(byUrgency)) {
    if (!allowed(issue.number) || running.has(String(issue.number))) continue;
    // 恢复 merging 也要解析目标分支（#592）：解析抛错（多个 branch: 标签、名字不合法）打 stuck 交给人、跳过
    // 这个议题，不让整轮挂掉；stuck 标签会让下一轮的列表不再选中它，不会反复打。
    // The merging resume resolves the target branch too (#592): a throwing resolution (several branch: labels, an
    // illegal name) marks the ticket stuck for a human and skips it rather than taking down the pass; the stuck label
    // keeps it out of next pass's listing, so it isn't marked repeatedly.
    let target: string;
    try {
      target = resolveTargetBranch(issue, project.branches ?? [], BASE_BRANCH);
    } catch (e) {
      console.log(t(`  ⚠ #${issue.number} 解析目标分支失败`, `  ⚠ #${issue.number}: resolving the target branch failed`));
      const r = attempt(() => markStuck(String(issue.number), errorLine(e), { phase: "schedule", class: "policy" }));
      if (!r.ok) console.warn(t(`  ⚠ #${issue.number} 打 ${LABEL.stuck} 失败：`, `  ⚠ Labelling #${issue.number} ${LABEL.stuck} failed: `) + r.out.slice(0, 200));
      continue;
    }
    // 恢复 merging 同样要认领（#370）：resume 跳过认领是 f9f96e5 旧实现的漏洞。这个循环每轮都跑，
    // 传 quiet 压掉「已被认领」日志，免得每轮刷屏。
    // Resuming a merge claims too (#370): skipping the claim on resume was the old f9f96e5 implementation's flaw.
    // This loop runs every pass, so quiet is passed to keep the taken log from spamming every round.
    start({ id: String(issue.number), title: issue.title, branch: ownBranch(issue.number), target, ...protectedGrant(issue), afterMainFix: isAfterMainFix(issue.labels, LABEL.waitingMain) }, true, true);
  }

  // PR 验收（#656 起收集候选、#708 起起会话，ADR 0017）：开关打开才在 plan 之前收集候选并逐行列出，然后
  // 后台对第一个没被挡住的候选跑一次验收（acceptOne，同一时间最多一个、不阻塞主循环，但占一个空位、
  // 满了本轮不起，#664；设了范围时先认领 PR、结束释放，验满上限的打 stuck 只评论一次，#723）；关着整块跳过、
  // 不碰 listAllOpenPrs。trustedLabelOk 照 holdUntrusted 的口径：forge 没有 labelActor 就认标签，有则只认
  // 宿主机 / 有写权限的人打的；isTrusted / labelActor / viewerLogin 抛错由 selectCandidates 的 per-PR catch
  // 挡成跳过，不挂整轮。
  // PR acceptance (candidates gathered since #656, sessions started since #708, ADR 0017): with the switch on,
  // candidates are gathered before plan and listed line by line, then one acceptance runs in the background for the
  // first candidate not blocked (acceptOne, at most one at a time, never blocking the loop but holding one slot and
  // skipping the pass when every slot is taken, #664; with a scope the PR is claimed first and released on the way
  // out, and over-limit ones get one stuck comment, #723); off, the whole block is
  // skipped and listAllOpenPrs untouched. trustedLabelOk mirrors holdUntrusted's convention: no labelActor on the
  // forge honours the label, otherwise only the host / someone with write access applying it counts; throws from
  // isTrusted / labelActor / viewerLogin are caught by selectCandidates' per-PR catch into skips, never taking down the pass.
  if (project.prAcceptance.enabled) {
    // 轮次加 1（#739：schedule() 里拿不到主循环的 pass，每进一次验收块加 1），退避的「第几轮」按它算。
    // The pass increments (#739: schedule() can't reach the main loop's pass, so once per entry into the
    // acceptance block), and the backoff's "which pass" is measured by it.
    acceptPass++;
    const selection = gatherPrAcceptance({
      listAllOpenPrs: forge.listAllOpenPrs?.bind(forge),
      isTrusted: isTrustedAuthor,
      trustedLabelOk: (id) =>
        forge.labelActor === undefined ||
        labelActorOk(forge.labelActor(id, LABEL.trusted), {
          agentLogin: project.agentLogin,
          viewerLogin: () => forge.viewerLogin(),
          permission: (l) => forge.repoPermission(l),
        }),
      hostComments: (id) => hostBodies(forge.issueComments(id)),
      root: process.cwd(),
      labels: { noAccept: LABEL.noAccept, trusted: LABEL.trusted },
    });
    for (const line of formatPrAcceptance(selection)) console.log(line);
    // 验满上限的 PR（#723、ADR 0017「触发与重验」）：打 stuck 留给人，只评论一次——评论带
    // PR_ACCEPT_OVER_LIMIT_MARK，下一轮起 noticed 为 true、不再发（人去掉 stuck 也不会每轮打回来）；标记只认
    // 宿主机身份（hostComments 已过滤，PR 作者伪造的不算）。失败只警告，下一轮 noticed 仍是 false、再试。
    // Over-limit PRs (#723, ADR 0017 "trigger and re-acceptance"): label stuck and leave them to a human, commenting
    // once — the comment carries PR_ACCEPT_OVER_LIMIT_MARK, so from the next pass noticed is true and it never goes
    // out again (a human removing stuck doesn't get re-labelled every pass); the marker counts host identities only
    // (hostComments already filtered; a copy forged by the PR author doesn't count). Failures only warn; noticed
    // stays false next pass and it retries.
    for (const o of selection.overLimit) {
      if (o.noticed) continue;
      const r = attempt(() =>
        markStuck(
          o.id,
          t(`PR 已验 ${o.count} 次达上限 ${MAX_ACCEPT}，不再自动验收`, `This PR was accepted ${o.count} times, hitting the cap of ${MAX_ACCEPT}; it is no longer accepted automatically`),
          { phase: "accept", class: "policy" },
          t(`人看过后合并或关闭这个 PR；去掉 ${LABEL.stuck} 不会重新验收`, `A human merges or closes this PR after looking; removing ${LABEL.stuck} doesn't resume acceptance`),
          `\n\n${PR_ACCEPT_OVER_LIMIT_MARK}`,
        ),
      );
      if (!r.ok) console.warn(t(`  ⚠ PR 验收 #${o.id} 的超限 stuck 评论没发出去：`, `  ⚠ PR acceptance #${o.id}: couldn't post the over-limit stuck comment: `) + r.out.slice(0, 200));
    }
    // 上一轮的验收会话还没结束时只打印、不挑新候选（单飞）；已验 SHA 由候选筛选挡掉，进行中 / 标记发失败 /
    // 会话失败（精确键）、冲突 / base 已解析后 stale 过的组合（组合键，按候选当前 base 比对，base 或 head 变了
    // 才重试）、连 STALE_SKIP_AFTER 轮拿不到 base 的（精确键，#716）和认领退避期内的 PR 号（#739）由内存挡板
    // 挡住——不挡的话候选总取第一个没被挡的，前面的会饿死后面的。失败事件由 acceptOne 记。
    // While a previous acceptance session is still running, print only and pick no new candidate (single-flight);
    // accepted SHAs are blocked by candidate selection, in-flight / marker-failed / session-failed ones (exact
    // keys), combinations that conflicted / went stale after the base resolved (combo keys, compared against the
    // candidate's current base, retried only when the base or head changed), those STALE_SKIP_AFTER passes
    // without a base in a row (exact key, #716) and PR numbers inside their claim backoff (#739) by the in-memory
    // layers — without them the first unblocked candidate would starve the rest. Failure events are
    // acceptOne's.
    if (acceptRunning) {
      console.log(t("  PR 验收：上一轮的验收会话还没结束，本轮不挑新候选", "  PR acceptance: the previous acceptance session is still running; no new candidate this pass"));
    } else if (stopClaiming) {
      // #875 优雅退出：停领中不再挑新的验收候选——验收会话和 prep 一样是要停的新开工。
      // The #875 graceful stop: no new acceptance candidate while draining — an acceptance session is new work, exactly what a stop must halt.
      console.log(t("  PR 验收：停领中，本轮不挑新的验收候选", "  PR acceptance: draining; no new acceptance candidate this pass"));
    } else if (busy() >= MAX_PARALLEL) {
      // 起验收前再看一眼空位（#664）：验收也占空位（busy 里含 acceptSlotsTaken），而恢复 merging 的议题直接
      // start、不查空位，走到这里空位可能已被占满——满了这轮不起，等有空位再验（验收结束时 signalSlotFreed
      // 叫醒主循环；被恢复的议题让出空位时也一样）。
      // Re-check the slots before starting an acceptance (#664): an acceptance takes a slot too (busy includes
      // acceptSlotsTaken), and a resumed merging ticket starts directly without a slot check, so slots can already
      // be full here — full means no session this pass; it waits for a free slot (the acceptance's signalSlotFreed
      // wakes the loop when it ends, and so does a resumed ticket freeing its slot).
      console.log(t("  PR 验收：空位已满，本轮不起验收会话", "  PR acceptance: all parallel slots are taken; no acceptance session this pass"));
    } else {
      // 候选当前的 base：只读本地跟踪 ref、不 fetch（tempMerge 每次都会 fetch 刷新它），读不到为空串——
      // 空串不会和任何记过的组合键对上（空串 baseSha 不进集合），等于放行。
      // The candidate's current base: the local tracking ref only, no fetch (every tempMerge fetches and
      // refreshes it), empty when unreadable — matching no recorded combo key (empty baseShas never enter), i.e.
      // let through.
      const baseShaOf = (c: PrAcceptCandidate): string => {
        const r = trySh("git", ["rev-parse", "--verify", "--end-of-options", `refs/remotes/${REMOTE}/${c.base}^{commit}`]);
        return r.ok ? r.out.trim() : "";
      };
      // 先滤掉退避期内的 PR 号——认领绑的是 PR（键是 PR 号），不按 id@headSha 计：head 变了，占着认领的还是
      // 那张 PR 的。不滤的话，被别的进程长期占着的 PR 每轮 claim 都失败、又一直排在候选最前，后面的 PR
      // 永远轮不到（和 #716 同类问题）。
      // PR numbers inside their backoff are filtered out first — a claim binds to the PR (keyed by PR number), not
      // to an id@headSha: a changed head still finds the same PR held. Without the filter, a PR whose claim another
      // process holds long-term fails its claim every pass while sitting at the front of the list, and the PRs
      // behind never get a turn (the same class of problem as #716).
      const claimable = selection.candidates.filter((c) => !claimBackedOff(acceptClaimBackoff, c.id, acceptPass));
      // 起会话前认领 PR（#723、ADR 0014 / 0017「调度」）：设了范围才认领（claimTicket 里短路，单人行为不变），
      // 认领评论发到 PR 上、本进程的键带 pr- 前缀（变量名别用 key——上面已有 id@headSha 的键）。认领带 peek
      // 预检（#739）：别的进程占着就不留评论直接失败，失败的候选进 pickClaimedCandidate 本轮的局部 skip、同一轮
      // 接着挑下一个；连续失败由 acceptClaimBackoff 按轮数退避，不进 acceptFailed（那是「本次运行不再验」的
      // 语义，认领失败只是现在占不着）。
      // Claim the PR before starting the session (#723, ADR 0014 / 0017 "scheduling"): claiming happens only with
      // a scope (short-circuited inside claimTicket; a single user's behaviour is unchanged), the claim comment
      // goes to the PR while this process's key carries the pr- prefix (not named key — the id@headSha one above
      // already is). The claim carries the peek pre-check (#739): held by another process means no comment and a
      // straight failure, and a failed candidate enters pickClaimedCandidate's this-pass local skip while the same
      // pass moves on to the next one; failures in a row back off by pass in acceptClaimBackoff, never into
      // acceptFailed (that one means "never again this run" — a failed claim only means not held right now).
      const next = pickClaimedCandidate(
        claimable,
        new Set([...acceptInFlight, ...acceptFailed, ...acceptStaleSkipped]),
        acceptTriedCombos,
        baseShaOf,
        (c) => {
          const ok = claimTicket(prClaimKey(c.id), true, c.id, true);
          recordClaim(acceptClaimBackoff, c.id, acceptPass, ok);
          // 退避期内被跳过的 PR 只在开始退避时打这一行（#739：不每轮刷）。
          // A PR skipped inside its backoff logs this line only when the backoff starts (#739: not every pass).
          if (!ok && claimBackedOff(acceptClaimBackoff, c.id, acceptPass)) {
            console.log(
              t(
                `  PR 验收 #${c.id}：连续 ${CLAIM_BACKOFF_AFTER} 次认领失败（别的进程占着或评论读不了），接下来 ${CLAIM_BACKOFF_PASSES} 轮不再尝试`,
                `  PR acceptance #${c.id}: claim failed ${CLAIM_BACKOFF_AFTER} times in a row (held by another process or comments unreadable); no more attempts for the next ${CLAIM_BACKOFF_PASSES} passes`,
              ),
            );
          }
          return ok;
        },
      );
      if (next !== undefined) {
        const key = `${next.id}@${next.headSha}`;
        const claimKey = prClaimKey(next.id);
        acceptInFlight.add(key);
        acceptRunning = true;
        void acceptOne(next)
          .then((outcome) => {
            // record-failed 按精确键进挡板（本次运行不再验这个 SHA）；conflict 和 base 已解析后的 stale 按组合键
            // 进（base 或 head 变了才重试，同一组合只 recordVerdict 一次——results 不每轮追加）；空串 baseSha 的
            // stale 不进组合挡板、下一轮再试（triedComboKey 给 undefined），但连击由 staleStreak 计数，连满
            // STALE_SKIP_AFTER 轮进 acceptStaleSkipped、本次运行跳过（#716：不跳过会一直排最前、饿死后面的）。
            // record-failed enters by the exact key (never accepted again this run); a conflict and a stale after
            // the base resolved enter by the combo key (retried only when the base or head changed, one
            // recordVerdict per combination — results don't append every pass); a stale with an empty baseSha
            // stays out of the combo set and retries next pass (triedComboKey gives undefined), but its streak
            // counts in staleStreak, and STALE_SKIP_AFTER rounds in a row move it into acceptStaleSkipped,
            // skipped for the rest of this run (#716: without the cap it would sit at the front, starving the rest).
            if (outcome.kind === "record-failed") acceptFailed.add(key);
            const combo = triedComboKey(next, outcome);
            if (combo !== undefined) acceptTriedCombos.add(combo);
            if (staleStreak(acceptStaleStreak, next, outcome)) {
              acceptStaleSkipped.add(key);
              console.log(
                t(
                  `  PR 验收 #${next.id}：连续 ${STALE_SKIP_AFTER} 轮拿不到 base（fetch 失败或 head 对不上），本次运行跳过 head ${next.headSha.slice(0, 7)}`,
                  `  PR acceptance #${next.id}: no base for ${STALE_SKIP_AFTER} passes in a row (fetch failed or the head mismatched); head ${next.headSha.slice(0, 7)} is skipped for the rest of this run`,
                ),
              );
            }
          })
          .catch((e) => {
            // 会话失败也进失败集合（review #708）：本次运行不再重跑这个 SHA——每轮重试只会持续花钱。
            // 连击键删掉：会话能起说明 base 拿到了，不该按「一直拿不到 base」计数。
            // A session failure enters the failed set too (review #708): this SHA isn't re-run in this run —
            // retrying every pass would only burn money. The streak key is deleted: a session that started means
            // the base was got, so it must not count toward "never got a base".
            acceptFailed.add(key);
            acceptStaleStreak.delete(key);
            console.warn(
              t(
                `  ⚠ PR 验收 #${next.id} 没跑成：${e instanceof Error ? e.message : e}（本次运行不再重跑这个 SHA）`,
                `  ⚠ PR acceptance #${next.id} didn't run: ${e instanceof Error ? e.message : e} (this SHA isn't re-run in this run)`,
              ),
            );
          })
          .finally(() => {
            acceptRunning = false;
            acceptInFlight.delete(key);
            // 会话结束（成功、抛错、冲突、stale 都走这里）释放认领（#723、ADR 0014：所有出口都释放），并让出
            // 验收占的空位、叫醒等空位的主循环（照交付议题 start 的 finally）。
            // The session's end (success, a throw, a conflict and a stale all land here) releases the claim
            // (#723, ADR 0014: every exit releases) and frees the acceptance's slot, waking the loop waiting
            // for one (as a delivery ticket's start finally does).
            releaseTicket(claimKey, next.id);
            signalSlotFreed();
          });
      }
    }
  }

  // 消费 retry / resume 请求（S10d，#281）：在 plan 之前——消费后 phaseResult 不再是 cancelled，本轮调度就能重新选
  // 这个议题。不放进 plan（prep 循环里还有一次 quiet 调用，那里不该消费）。
  // Consume the retry / resume requests (S10d, #281) before plan — once consumed the phaseResult is no longer
  // cancelled and this very pass can pick the ticket again. Never inside plan (the prep loop makes one quiet call
  // there that must not consume).
  consumeRequests(new Set(running.keys()));

  // Plan
  const issues = plan(new Set(running.keys()), MAX_PARALLEL - busy());
  if (issues.length === 0) {
    // 这次 prep 拆出的子议题还没 prep 过（下次才看到），这时不能当作没活可做。
    // 只认这次新出现的议题：留在 toPrep 里的议题（如等 blocker）下次仍不会有新议题。
    // 带 needs-triage 的议题（等维护者确认）进不了 toPrep，不算新拆出的子议题，否则每轮都立即重排（#329）。
    // Children split off by this prep haven't been prepped yet (they're seen next pass), so this can't count as having nothing to do.
    // Only tickets that newly appeared count: tickets left in toPrep (e.g. waiting on blockers) won't yield new ones next time either.
    // Tickets with needs-triage (waiting for a maintainer) never enter toPrep and don't count as newly split, or every pass would reschedule immediately (#329).
    const prepped = new Set(toPrep.map((issue) => issue.number));
    const split = newlySplit(
      listIssues([LABEL.picked], [LABEL.prepped, LABEL.prOpen, LABEL.stuck]).filter((issue) => allowed(issue.number)),
      prepped,
      [LABEL.needsTriage],
    );
    const children = split.map((n) => `#${n}`);
    if (split.length > 0) console.log(t(`拆出了子议题 ${children.join("、")}，马上 prep。`, `Split off ${children.join(", ")}; prepping them now.`));
    return { started: 0, ready: 0, split: split.length > 0 && prepLimitedUntil === undefined, prepLimitedUntil };
  }
  let started = 0;
  for (const issue of issues) {
    // 认领成功才打「开工」日志、才数进 started（#370）：被别人认领的议题本轮不开工，留给认领它的那台。
    // The start log and the started count come only after a successful claim (#370): a ticket claimed by someone else
    // doesn't start this pass and stays with whoever claimed it.
    if (!start(issue)) continue;
    console.log(`  ${t("开工", "Starting")} #${issue.id}: ${issue.title} → ${issue.branch}`);
    started += 1;
  }
  return { started, ready: issues.length, split: false, prepLimitedUntil };
}

// 最近一次展开的结果（#623）：被选议题 → 全部后代，加上展开树里自己已拆分的议题。refreshOnly 更新，onlyStates 拿它
// 把已拆分的被选议题换成没再拆分的后代（叶子）。
// The latest expansion (#623): selected ticket → all its descendants, plus the tickets in the tree that have split
// themselves. refreshOnly updates it; onlyStates uses it to swap a split selected ticket for its unsplit descendants (leaves).
let onlyExpanded: OnlyExpansion = { descendants: new Map(), split: new Set() };
/**
 * 每轮重读范围文件（#874）：读配置目录下的 only.txt（join(configDir(), "only.txt")，设了 SANDCASTLE_PROJECT_DIR
 * 时路径跟着 configDir 走）。文件存在时整体替换环境变量 SANDCASTLE_ONLY（不取并集：从文件里删掉的议题，只要还在
 * 环境变量里就继续被领取），文件不存在时用环境变量，文件为空（只有注释或空行也算）表示不限范围；空位全满的轮
 * 也读（同 reloadModels 的理由：改了配置下一轮生效）。名字解析不出（onlyTicketNumbers 返回 undefined）时按
 * only-scope.ts 的 onlyReloadAction：上一轮有范围就沿用，上一轮不限范围就暂停领新议题（onlyPaused，不放开——人写了
 * 名单说明想收窄），已暂停的继续暂停（stillPaused，#891，文案不再说成沿用上一轮的范围）；都打警告（每轮重打，照 reloadModels 的警告写法——改坏了一直放着就要一直提醒）；文件读失败
 *（文件存在但读不到）也照此处理。根议题名单变了才打一行日志（没变不打；后代的增减由 refreshOnly 自己报），
 * 范围重建走 nextScope：移出的根议题连同累计的后代一起离开范围，留下的根议题保留已展开的后代（展开在 refreshOnly
 * 里做，本函数只动名单，不调 forge）。
 * Re-reads the scope file every pass (#874): reads only.txt in the config directory (join(configDir(), "only.txt"),
 * following SANDCASTLE_PROJECT_DIR). A present file replaces the SANDCASTLE_ONLY environment variable wholesale (no
 * union: a ticket removed from the file would keep being picked up while still listed in the variable); a missing one
 * falls back to the variable; an empty file (comments and blank lines included) means no scope limit. Read even when
 * every slot is taken (same reason as reloadModels: a change applies from the next pass). Unparsable names
 * (onlyTicketNumbers returning undefined) follow only-scope.ts's onlyReloadAction: a limited previous scope is kept,
 * an unlimited one pauses new pickups (onlyPaused, never opening up — a written list means narrowing), and an
 * existing pause stays paused (stillPaused, #891, no longer worded as keeping the previous scope); either way a
 * warning (reprinted every pass, written like
 * reloadModels's — a left-broken file keeps reminding); so does a failed file read (the file exists but can't be
 * read). One log line only when the root list changed (descendant changes are refreshOnly's own report); the scope
 * rebuild goes through nextScope: a removed root leaves with its accumulated descendants, a kept one retains its
 * expanded descendants (the expansion happens in refreshOnly — this function touches the list only, no forge calls).
 */
function reloadOnly(): void {
  let fileText: string | undefined;
  let readError: string | undefined;
  try {
    fileText = readFileSync(join(configDir(), "only.txt"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") readError = String(e).slice(0, 120);
  }
  const names = readError === undefined ? resolveOnlyRoots(fileText, process.env.SANDCASTLE_ONLY) : [];
  const numbers = readError === undefined ? onlyTicketNumbers(names) : undefined;
  // 名单来自本机文件、内容不可信：打进日志前截断（控制字符、超长行不刷屏）。 / The list comes from a local file and isn't trusted: truncate before logging (control characters and overlong lines don't flood the log).
  const clamp = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);
  const action = onlyReloadAction(numbers, onlyMode, onlyPaused);
  if (action.kind !== "replace") {
    const src = fileText !== undefined || readError !== undefined ? "only.txt" : "SANDCASTLE_ONLY";
    const why =
      readError !== undefined
        ? t(`only.txt 读不了（${readError}）`, `Couldn't read only.txt (${readError})`)
        : t(`${src} 里的名字认不出（${clamp(names.join("、"))}）`, `Can't parse the names in ${src} (${clamp(names.join(", "))})`);
    // 文案按动作分三种（#891）：已暂停后仍未解析出说「继续暂停、不领新议题」，不再误写成「沿用上一轮的范围」
    // （暂停时范围本来就是空，沿用无从谈起）；首次暂停说明成因。stillPaused 不重复落暂停状态——onlyPaused /
    // onlyScope 等上一轮已是暂停值，没有要变的。
    // The wording splits three ways by action (#891): a pause followed by another unparsable pass says "still paused,
    // no new tickets", no longer misreporting "keeping the previous scope" (while paused the scope is empty anyway,
    // nothing to keep); a first pause states the cause. stillPaused doesn't re-apply the pause state — onlyPaused /
    // onlyScope etc. already hold last pass's paused values, nothing to change.
    let what: string;
    if (action.kind === "keep") what = t("沿用上一轮的范围", "keeping the previous scope");
    else if (action.kind === "stillPaused") what = t("继续暂停、不领新议题（在跑的议题照常）", "still paused; no new tickets are taken (running ones carry on)");
    else what = t("上一轮不限范围，本轮起不领新议题（在跑的议题照常）", "the previous pass was unlimited, so no new tickets are taken (running ones carry on)");
    console.warn(
      t(
        `  ⚠ ${why}，${what}；写成议题号（可带 #，逗号或换行分隔）后下一轮生效`,
        `  ⚠ ${why}; ${what}. Write ticket numbers (a leading # is fine, comma or newline separated) and it applies next pass`,
      ),
    );
    if (action.kind === "pause") {
      onlyPaused = true;
      onlyNames = names;
      onlyRoots = undefined;
      onlyMode = true;
      onlyScope = new Set();
      onlyByRoot = new Map();
    }
    return;
  }
  const wasPaused = onlyPaused;
  onlyPaused = false;
  const key = (list: string[]) => [...list].sort().join(",");
  if (!wasPaused && key(names) === key(onlyNames)) return;
  onlyNames = names;
  onlyRoots = action.roots;
  onlyMode = action.roots.length > 0;
  const { scope, byRoot } = nextScope(action.roots, onlyByRoot, undefined);
  onlyByRoot = byRoot;
  onlyScope = scope;
  if (onlyMode) {
    const refs = clamp(action.roots.map((n) => `#${n}`).join(t("、", ", ")));
    console.log(
      t(
        `范围已更新（重读 only.txt）：只做 ${refs}`,
        `Scope updated (re-read only.txt): only ${refs}`,
      ),
    );
  } else console.log(t("范围已更新（重读 only.txt）：不限范围，处理全部带 Sandcastle 标签的议题", "Scope updated (re-read only.txt): no limit, every ticket labelled Sandcastle"));
}

/**
 * 重新展开选中范围（#623）：被选议题正文 `## Split into` 拆出的子议题自动算进范围（孙议题递归，expandOnly）。正文经
 * forge.issue 逐个取（不用 listSplitParents：它走搜索索引、有延迟，而且只返回 open 议题），出错按取不到处理
 *（fail-closed：这个议题不展开，范围宁可不变也不按猜的扩大）；取不到正文的议题不会再往下取它的子议题，所以 API
 * 调用数不超过展开的后代数（深度 3、总数 100 封顶）。每次调度 prep 前后各调一次：prep 前让上一轮拆出的子议题
 * 能进本轮的 toPrep，prep 后让刚拆出的子议题被 allowed 认到、触发 `split: true` 立即进入下一轮。根议题名单来自
 * reloadOnly 每轮重读的 only.txt / SANDCASTLE_ONLY（#874）；范围按 nextScope 重建——移出的根议题的后代在重读时
 * 已经丢掉，留下的根议题在上一轮累计的后代上并出本轮的展开。展开只会扩大名单，不绕过 --scope 过滤和
 * holdUntrusted 可信检查（那两步照旧各自跑）。
 * Re-expands the selection (#623): children split off via a selected ticket's `## Split into` count automatically
 * (grandchildren recursively, expandOnly). Bodies are fetched one by one via forge.issue (not listSplitParents: it
 * goes through the search index with a delay and only returns open tickets); an error counts as unavailable
 * (fail-closed: that ticket isn't expanded — the selection never widens on a guess), and a ticket whose body is
 * unavailable has no children fetched either, so the API calls stay within the descendant count (capped by depth 3
 * and total 100). Called once before and once after each pass's prep: before, so last pass's children enter this
 * pass's toPrep; after, so freshly split children pass allowed and trigger `split: true` into the next pass at once.
 * The root list comes from only.txt / SANDCASTLE_ONLY as re-read every pass by reloadOnly (#874); the scope is
 * rebuilt via nextScope — a removed root's descendants are already gone from the re-read, and a kept root's expansion
 * unions onto what earlier passes accumulated. The expansion only widens the list; it never bypasses the --scope
 * filter or holdUntrusted (both still run).
 */
function refreshOnly(): void {
  if (!onlyMode) return;
  // reloadOnly 已把名字解析进 onlyRoots；解析不出（undefined）时不动范围：上一轮的展开结果留给退出判定用
  //（警告已在重读时打过）。
  // reloadOnly has already parsed the names into onlyRoots; when undefined (unparsable) the scope stays: last pass's
  // expansion stays for the exit decision (the warning was printed at the re-read).
  if (onlyRoots === undefined) return;
  const expansion = expandOnly(onlyRoots, (n) => {
    const r = attempt(() => forge.issue(String(n)).body);
    return r.ok ? r.value : undefined;
  });
  const { scope, byRoot } = nextScope(onlyRoots, onlyByRoot, expansion);
  // `## Parent` 指回名单内父议题的子议题也算进范围（#961，#958 的决定 2、3）：对 open 议题逐个判定后并进本轮 scope。
  // 父议题集合只拿 onlyRoots（only.txt 原始名单），不拿已展开的 scope——不递归。不写进 byRoot / onlyExpanded：
  // 退出判定（onlyStates / onlyTargets）仍只看根议题和 Split into 展开的叶子，Parent 判进来的子议题不参与
  //（父议题还开着就不会提前退出）。每轮重建 scope，父议题移出名单后子议题下一轮随之移出。正文和名单都不可信，
  // 判定严格、出错按不算处理（inOnlyScope）；列议题失败只警告、不扩大范围（fail-closed）。
  // Children whose `## Parent` names a listed parent count as in scope too (#961, decisions 2 and 3 of #958): judge
  // each open ticket and union the hits into this pass's scope. The parent set is onlyRoots (the raw only.txt list),
  // never the expanded scope — no recursion. These hits don't go into byRoot / onlyExpanded: the exit decision
  // (onlyStates / onlyTargets) still walks roots and Split into's leaves only, so Parent hits stay out of it (the
  // still-open parent keeps the run from exiting early). The scope is rebuilt every pass, so once a parent leaves the
  // list its children drop out the next pass. Bodies and the list are untrusted: inOnlyScope judges strictly and
  // treats anything off as out of scope; a failed listing only warns and never widens the scope (fail-closed).
  const listed = attempt(() => forge.listOpenIssues([]));
  const parentAdded: number[] = [];
  if (listed.ok) {
    for (const i of listed.value) {
      const ref = String(i.number);
      if (scope.has(ref) || !inOnlyScope(i.number, i.body, onlyRoots)) continue;
      scope.add(ref);
      // 对照替换前的 onlyScope：上一轮已算进来的不再报，只报这轮新命中的。 / Against onlyScope before the swap: report only this pass's new hits, not ones already in scope.
      if (!onlyScope.has(ref)) parentAdded.push(i.number);
    }
  } else console.warn(t("  ⚠ 列 open 议题失败，## Parent 指向的子议题这轮不并入指定范围：", "  ⚠ Listing open tickets failed; children whose ## Parent names a listed parent stay out of scope this pass: ") + listed.out.slice(0, 200));
  // 对照替换前的 onlyScope 找新算进来的后代：根议题的新增由 reloadOnly 的「范围已更新」报，这里只报拆出的后代。
  // Descendants newly in scope, against onlyScope before the swap: new roots are reported by reloadOnly's "scope
  // updated" line, so this reports split-off descendants only.
  const added: number[] = [];
  for (const set of byRoot.values())
    for (const n of set)
      if (!onlyScope.has(String(n))) added.push(n);
  onlyByRoot = byRoot;
  onlyScope = scope;
  onlyExpanded = expansion;
  if (added.length > 0) {
    const refs = [...new Set(added)].sort((a, b) => a - b).map((n) => `#${n}`).join(t("、", ", "));
    console.log(t(`范围：拆出的子议题 ${refs} 自动算进指定范围`, `Scope: split-off children ${refs} count as named automatically`));
  }
  // Parent 命中的和拆出的后代分开报：成因不同（Split into 清单 vs 子议题自称的 Parent），排障时好区分。
  // Parent hits get their own line apart from split-off descendants: different causes (the Split into list vs a
  // child's self-declared Parent), easier to tell apart when debugging.
  if (parentAdded.length > 0) {
    const refs = [...new Set(parentAdded)].sort((a, b) => a - b).map((n) => `#${n}`).join(t("、", ", "));
    console.log(t(`范围：## Parent 指向名单内父议题的子议题 ${refs} 也算进指定范围`, `Scope: children whose ## Parent names a listed parent (${refs}) count as named too`));
  }
}

/**
 * SANDCASTLE_ONLY 指定议题当前的状态（#388）：已关闭看 issueState（查询出错按 open，missing / 没 prep、被可信
 * 作者过滤挡住等都不算「要人处理」，归 waiting）；stuck 按标签；等人合并 = 有 open PR 且不在等 main 修好
 * （ADR 0007：等 main 修好属于继续等）；在跑 / 等 CI 看 running。查不到的信息（标签、PR 查询出错）一律按
 * waiting 算：宁可多空转到 maxIdlePolls，也不提前结束还有机会自己往下走的运行（议题上 sandcastle:decided 评论选了 A）。
 * The current state of each ticket named in SANDCASTLE_ONLY (#388): closed via issueState (a failed lookup counts as
 * open; missing / not prepped / held by the trusted-author filter isn't human work and lands in waiting); stuck via its
 * label; awaiting merge = an open PR without waiting-for-main (ADR 0007: waiting for main to be fixed counts as still
 * waiting); running / waiting for CI via running. Unavailable information (a failed label or PR lookup) always counts
 * as waiting: better to idle up to maxIdlePolls than end a run that could still progress on its own (choice A in the
 * ticket's sandcastle:decided comment).
 */
function onlyStates(): ReadonlyMap<number, OnlyState> {
  const states = new Map<number, OnlyState>();
  const withLabel = (label: string): Set<number> | null => {
    const r = attempt(() => forge.listOpenIssues([label]));
    return r.ok ? new Set(r.value.map((i) => i.number)) : null;
  };
  const stuck = withLabel(LABEL.stuck);
  const waitingMain = withLabel(LABEL.waitingMain);
  // reloadOnly 每轮解析好的根议题号；解析不出（undefined）时返回空 Map（onlyStop 判 undefined），这一轮不退出，
  // 不静默漏议题。
  // The root numbers reloadOnly parses every pass; when undefined (unparsable) it returns an empty Map (onlyStop
  // says undefined) so this pass doesn't exit, instead of silently dropping a ticket.
  if (onlyRoots === undefined) return states;
  // 已拆分的被选议题换成它没再拆分的后代（叶子，#623）：拆过的议题（含中间层子议题）会一直 open，按它算会永远是
  // waiting、空转到 maxIdlePolls；正文取不到或到了深度上限的后代照旧留下（fail-closed）。
  // A selected ticket that has split gives way to its unsplit descendants (leaves, #623): a split ticket (mid-level
  // children included) stays open and would count as waiting forever, idling to maxIdlePolls; descendants whose body
  // is unavailable or that sit at the depth cap stay (fail-closed).
  for (const n of onlyTargets(onlyRoots, onlyExpanded)) {
    if (issueState(n) === "closed") states.set(n, { kind: "closed" });
    else if (running.has(String(n))) states.set(n, { kind: "waiting" });
    else if (stuck?.has(n)) states.set(n, { kind: "stuck" });
    else if (waitingMain?.has(n)) states.set(n, { kind: "waiting" });
    else {
      const pr = attempt(() => prFor(n));
      if (pr.ok && pr.value) states.set(n, { kind: "awaitingMerge", pr: pr.value.id });
      else states.set(n, { kind: "waiting" });
    }
  }
  return states;
}

// 有空位就调度一次；然后等「有议题做完」或「过了 POLL_INTERVAL_MS」，先到哪个算哪个。
// 等人审的 PR 合入、blocker 关闭、人去掉 stuck 之后，下一次轮询就能开工，不用等正在做的议题做完。
// 没有议题在做、也开不出新议题时算一次空转；连续 MAX_ITERATIONS 次空转就结束运行。
// Schedule once when a slot is free; then wait for "a ticket finished" or "POLL_INTERVAL_MS passed", whichever comes first.
// Once a PR under review is merged, a blocker closes or a human removes stuck, the next poll can start work without waiting for running tickets.
// Nothing running and nothing startable counts as an idle poll; MAX_ITERATIONS idle polls in a row end the run.
// ---------------------------------------------------------------------------
// 开跑前：运行锁 → podman 检查 → 清孤儿容器；Ctrl-C 的提示（baseline 也一样，它也建沙箱）
// Before starting: run lock → podman check → orphan container cleanup; the Ctrl-C notice (baseline too, since it also creates sandboxes)
// ---------------------------------------------------------------------------
// 同一仓库同时只跑一个 sandpipe：两个进程会抢同一个议题、同一个 worktree，清孤儿容器也会删掉对方正在用的。
// 锁文件里是一份租约（S10a，#278）：pid、host、本机标识、进程启动时间。上次被 SIGKILL 留下的锁 pid 已死、直接接管；
// pid 活着但启动时间对不上（PID 被别的进程复用）也接管；pid 活着且是同一进程、或租约在另一台机器上就不接管——
// 同一台机器按本机标识判断（#483）：先比稳定的 machineId，缺了才比 hostname，hostname 变了不再挡本机死锁的接管。
// Only one sandpipe per repository at a time: two processes would fight over the same tickets and worktrees, and orphan cleanup would remove the other's live containers.
// The lock file holds a lease (S10a, #278): pid, host, machine identity, process start time. A lock left by a SIGKILLed run has a dead pid and is taken over; a live pid whose start time no longer matches (the pid was reused by another process) is taken over too; a live pid that is still the same process, or a lease on another machine, is never taken over —
// same-machine is decided by the machine identity (#483): the stable machineId first, hostname only when it's missing, so a changed hostname no longer blocks taking over this machine's own dead lock.
const runLock = acquireRunLock(runLockPath(process.cwd()));
if (!runLock.ok) throw new Error(lockHeldMessage(runLock.holder, runLock.pid));
process.on("exit", runLock.release);
// 托管沙箱的孤儿回收（S13，#216）：provider 工厂带 reapOrphans（daytonaSandbox）时，拿到运行锁后先删本仓库其他运行留下的远端沙箱——
// 宿主机崩溃或断网时它们可能还在跑旧会话，删掉才不会和这次的会话并行。失败只告警。
// Hosted-sandbox orphan reclaim (S13, #216): when the provider factory has reapOrphans (daytonaSandbox), once the run lock is held, first
// delete this repo's remote sandboxes left by other runs — after a host crash or network loss they may still be running an old session,
// and deleting them keeps it from running alongside this one. Failure only warns.
{
  const reap = (project.sandbox as { reapOrphans?: () => Promise<number> }).reapOrphans;
  if (typeof reap === "function") {
    try {
      const n = await reap();
      if (n > 0) console.log(t(`  🧹 删掉了本仓库上次运行留下的 ${n} 个远端沙箱`, `  🧹 Deleted ${n} remote sandbox(es) left by this repo's previous runs`));
    } catch (e) {
      console.warn(t("  ⚠ 远端沙箱孤儿回收失败：", "  ⚠ Remote sandbox orphan reclaim failed: ") + errorLine(e));
    }
  }
}
// 租约心跳（S10a，#278）：unref 的定时器只刷 heartbeatAt（展示和后续 gc 报告用），不参与接管判断——进程活着但
// 卡住也不接管；写失败在 heartbeat 里只警告。
// The lease heartbeat (S10a, #278): an unref'd timer that only refreshes heartbeatAt (display and future gc
// reports); never part of the takeover decision — a live but stuck process isn't taken over either. Write
// failures only warn inside heartbeat.
setInterval(runLock.heartbeat, LEASE_HEARTBEAT_MS).unref();
// 取消请求扫描（S10c，#280）：unref 的定时器每 5 秒扫一次请求目录，对上正在跑的议题就 abort 它的 controller；
// unref 让它不挡进程退出（和心跳同一个写法）。
// The cancel-request scan (S10c, #280): an unref'd timer scans the request directory every 5 s and aborts a running
// ticket's controller on a match; unref keeps it from holding the process open (same style as the heartbeat).
setInterval(scanCancelRequests, CANCEL_SCAN_MS).unref();
// 每次现取：心跳会换掉租约对象，startDelivery 记 resource 要拿最新的 heartbeatAt。runLock 是 const，箭头函数里
// ok 的收窄还在。 / Fetched fresh each time: heartbeats swap the lease object, and startDelivery recording resource
// needs the latest heartbeatAt. runLock is const, so the ok narrowing survives inside the arrow.
const currentLease = () => runLock.lease;
// 日志轮转（#155）：拿到锁之后清一次，主循环每轮开头再清一次，一直运行时 .sandcastle/logs/ 不再无限增长。
// Log rotation (#155): prune once after taking the lock and again at the top of each main-loop pass, so an always-on run no longer grows .sandcastle/logs/ without bound.
pruneLogDir();
// 停止上限（#875）：SANDPIPE_STOP_TIMEOUT 解析成毫秒，默认 600 秒；提示行里说的秒数取自它，改环境变量即生效。
// The stop deadline (#875): SANDPIPE_STOP_TIMEOUT parsed to ms, 600 s by default; the seconds quoted in the notice
// come from it, so changing the env var changes both.
const stopTimeoutMsValue = stopTimeoutMs(process.env.SANDPIPE_STOP_TIMEOUT);
const { drained } = onInterrupt(
  () => ({
    inProgress: [...running.keys()].filter((id) => !ciWaiting.has(id)),
    waitingChecks: [...ciWaiting],
  }),
  // Ctrl-C / SIGTERM 给每个进行中的议题同步写一条 cancelled 事件（S09b，#274）：signal 文本被 classifyFailure 归
  // cancelled、reason 是 interrupt signal；recordIssueFailure 内部已包 try/catch，exit 处理里同步安全。
  // Ctrl-C / SIGTERM records one cancelled event per in-progress ticket, synchronously (S09b, #274): classifyFailure
  // classes the signal text cancelled with reason "interrupt signal"; recordIssueFailure already swallows its own
  // failures, so it's sync-safe inside the exit handler.
  (inProgress, signal) => {
    for (const id of inProgress) recordIssueFailure(signal, { issue: id, phase: "interrupt", class: "cancelled" });
  },
  // Ctrl-C / SIGTERM 退出前发一条 exited（#398）：onInterrupt 里先 await 它再退出（capWait 封顶 10 秒、第二次
  // 信号不等），原因写明信号和退出时还在进行中的议题。notifier 从不 reject，重试一次最坏约 25 秒，靠封顶兜住。
  // #570 起 ECS 工厂带 stopRunTasks（鸭子读，别的 sandbox 没有）：退出前停掉本次运行在本仓库的任务，防孤儿
  // 任务一直计费；与通知并行（共用同一封顶，不串行在通知之后），失败只告警不挡退出。
  // Before exiting on Ctrl-C / SIGTERM one exited goes out (#398): onInterrupt awaits it first (capped at 10 s by
  // capWait, a second signal doesn't wait), the reason naming the signal and the tickets still in progress. The
  // notifier never rejects, but one retry can take ~25 s at worst — the cap covers that. Since #570 the ECS factory
  // carries stopRunTasks (duck-read; other sandboxes have none): before exit it stops this run's tasks in this repo,
  // so an orphaned task stops billing; it runs in parallel with the notification (sharing the same cap, never
  // serialized after it), and a failure only warns — it never blocks the exit.
  (signal, inProgress) => {
    const stopRunTasks = (project.sandbox as { stopRunTasks?: () => Promise<void> }).stopRunTasks;
    return Promise.all([
      notifier({ event: "exited", reason: M.notifyExitedSignal(signal, inProgress) }),
      typeof stopRunTasks === "function"
        ? stopRunTasks().catch((e: unknown) =>
            console.warn(t("  ⚠ 停止本次运行的 ECS 任务失败：", "  ⚠ Failed to stop this run's ECS tasks: ") + errorLine(e)),
          )
        : undefined,
    ]).then(() => undefined);
  },
  // capMs 用默认 10 秒：参数按位置传，drain 前面显式给 undefined。
  // capMs keeps its default 10 s: arguments are positional, so undefined goes before drain explicitly.
  undefined,
  // #875 优雅退出的 drain：第一个信号不退出——置停领标志、打一行、叫醒主循环（可能正睡在 waitForSlotOrPoll 里），
  // 超过 stopTimeoutMsValue 还没等空由 onInterrupt 自己走既有退出路径强杀。
  // The #875 graceful-stop drain: the first signal doesn't exit — it sets the stop-picking flag, prints a line and
  // wakes the loop (possibly sleeping in waitForSlotOrPoll); past stopTimeoutMsValue still undrained, onInterrupt's
  // own timeout takes the existing exit path by force.
  {
    timeoutMs: stopTimeoutMsValue,
    onStop: () => {
      stopClaiming = true;
      drainWake.abort(); // 正在等额度的 sleepUntil 立即醒来（#891） / sleepUntil waits on quota wake at once (#891)
      console.log(t(
        `  ⏹ 收到中断信号：停领新议题，等在跑的会话结束（最多 ${Math.round(stopTimeoutMsValue / 1000)} 秒，SANDPIPE_STOP_TIMEOUT 可调）；再收到一次信号立即退出`,
        `  ⏹ Interrupt signal received; no new tickets will be picked up. Waiting for the running sessions to finish (at most ${Math.round(stopTimeoutMsValue / 1000)} s, configurable via SANDPIPE_STOP_TIMEOUT); another signal exits immediately`,
      ));
      signalSlotFreed();
    },
  },
);
// 默认的 podman 沙箱：先确认 podman 能用（macOS 上 podman machine 没起时，之前会在 prep 里报一长串堆栈、最后提示「没有可开工的议题」），
// 再删掉本仓库上次运行留下的容器（主进程被 SIGKILL、运行中途 podman 挂掉时库来不及删）。持有运行锁，这时本仓库的容器全是孤儿；别的仓库的不碰。
// With the default podman sandbox: first make sure podman works (on macOS with the podman machine stopped, prep used to print a long stack and end with "no tickets can start"),
// then remove this repository's containers left by the last run (the library can't remove them when the main process is SIGKILLed or podman dies mid-run). We hold the run lock, so all of this repo's containers are orphans now; other repositories' are never touched.
if (!project.customSandbox) {
  const problem = podmanProblem();
  if (problem)
    throw new Error(
      t(
        `podman 用不了：${problem}。macOS 上先运行 podman machine start，然后重试（sandpipe doctor 可以检查）`,
        `podman isn't usable: ${problem}. On macOS run podman machine start first, then retry (sandpipe doctor can check)`,
      ),
    );
  reportOrphans(removeOrphanContainers(process.cwd(), false));
  // 镜像不是按当前 Containerfile 建的（label 记的哈希对不上，含老镜像没打过 label）：警告一次，不挡运行，doctor --fix 重建；镜像不存在时不在这里报（prep 里另有说法）。
  // The image wasn't built from the current Containerfile (the label's hash doesn't match, including old images with no label): warn once without blocking the run; sandpipe doctor --fix rebuilds it. An absent image isn't reported here (prep has its own message).
  const stale = imageStaleWarning(defaultImageName(process.cwd()), findContainerfile(process.cwd(), configDir(process.cwd())));
  if (stale) console.warn(`⚠ ${stale}`);
}
// 环境指纹（#240 / S06a）：每次 run 启动往 env.jsonl 记一条，只记录、不拦截（#209「配置兼容」）；
// 自定义沙箱时不调 podman，镜像 ID / 架构 / Containerfile 哈希不写，配置指纹照记（见议题里的 decided 评论）。
// runEnv 留给 S06c（逐个沙箱记录）/ S06d（依赖缓存）复用。
// Environment fingerprint (#240 / S06a): one record into env.jsonl per run startup, recorded but never enforced (#209 "config compat");
// with a custom sandbox podman isn't called, so image ID / arch / Containerfile hash are omitted while the config fingerprint is still recorded (see the ticket's decided comment).
// runEnv is kept for S06c (per-sandbox records) / S06d (dependency caching) to reuse.
const runEnv = {
  ...(project.customSandbox
    ? {}
    : {
        imageId: imageId(defaultImageName(process.cwd())),
        arch: hostArch(),
        // 工具链 = Containerfile 哈希（imageLabel）：S06b 后工具版本都写在 Containerfile 里，不进容器探测。
        // Toolchain = the Containerfile hash (imageLabel): after S06b every tool version lives in the Containerfile; nothing is probed inside the container.
        toolchain: imageLabel(defaultImageName(process.cwd())),
      }),
  config: configFingerprint(project.install, project.runPolicy),
};
recordEnv({ kind: "run", at: new Date().toISOString(), ...runEnv });
// 门槛依赖的服务（gate.services）：启动时逐个连一次，连不上直接退出，不等第一个议题跑到门槛才发现（#55）。
// Services the gate depends on (gate.services): connect to each once at startup and exit if any is unreachable, instead of finding out when the first ticket reaches the gate (#55).
{
  const problem = await servicesProblem(project.gate.services ?? [], probeTcp);
  if (problem) throw new Error(problem);
}
// 旧控制器名下的遗留交付记录收尾（#1159，ADR 0009 / 0014）：拿到运行锁后启动时一次，owner 不是本控制器（含没有
// resource 字段的老记录）的未结束记录标成 ended / interrupted——不用 cancelled，cancelledLocally 会把议题一直
// 跳过、回不了队列；议题下一轮排期照现有规则重新排上。已 ended 的不动；running 集合此刻必为空（进程刚拿到锁、
// 还没接手任何交付），照函数签名传入。本地已取消（phaseResult 为 cancelled）的记录不收尾，留给 retry / resume，
// 用户的取消不因重启丢失；不删文件、events 由收尾循环里的补写块按会话日志 mtime 补（#1200）。位置在服务可达检查
// 之后：连不上服务的启动直接退出，不收尾任何东西。
// Close-out of leftover delivery records under an old controller (#1159, ADR 0009 / 0014): once at startup after
// taking the run lock, unfinished records owned by someone other than this controller (including old records
// without a resource field) become ended / interrupted — never cancelled, which would keep cancelledLocally
// skipping the ticket forever; the ticket re-enters the next scheduling pass under the existing rules. Already-ended
// ones are untouched; the running set is necessarily empty here (the process just took the lock and hasn't picked up
// any delivery yet), passed to match the function's signature. Locally cancelled records (phaseResult cancelled) are
// not closed out but left for retry / resume, so a restart never drops the user's cancellation; no files deleted;
// events are backfilled inside the close-out loop from the session logs' mtimes (#1200). It sits after the service
// reachability check: a startup that can't reach its services exits without closing anything out.
const foreignEvents = readEvents(process.cwd());
for (const s of interruptForeignDeliveries(process.cwd(), leaseOwner(currentLease()), new Set(running.keys()))) {
  console.log(t(`🧹 #${s.issue} 的交付记录属于已退出的控制器，标为中断`, `🧹 #${s.issue}'s delivery record belongs to an exited controller, marked interrupted`));
  // 控制器没写 SIGTERM 事件就消失（kill -9、断电、容器被收走）时，时间线没有可认领的中断、前一次会话会照
  // #1149 标成「已结束（结果未知）」。这里按本议题会话日志的最大 mtime（旧控制器最后一次确定还活着的时刻）
  // 补一条与 SIGTERM 同形状的 interrupt / cancelled 事件（#1200，#1198 之二），#1178 / #1199 的认领窗直接认出、
  // 前一段标「已中断」。收尾在恢复之前跑，这个时刻一定早于恢复的开工头、落在认领窗里；不用 now（那晚于真实
  // 中断，可能落出窗外）。只取本议题的会话日志（readTimelineInput 的 logs 还含门槛 / prep 日志，它们的 mtime
  // 不是控制器的存活时刻）；拿不到可靠时刻（日志被清理、mtime 落在开工之前或未来、90 秒内已有 SIGTERM 事件
  // ——正常退出已记过）就不写，照旧「结果未知」。整个块包在 try/catch 里：补事件只是观测数据，出错只警告、
  // 不写事件，绝不能挡住启动。
  // When a controller vanished without writing its SIGTERM event (kill -9, power loss, a reaped container), the
  // timeline has no interrupt to claim and the previous session reads "ended, result unknown" per #1149. Here one
  // SIGTERM-shaped interrupt / cancelled event is backfilled from the largest mtime among the issue's session logs
  // (the last moment the old controller was certainly alive; #1200, one of #1198), which the #1178 / #1199 claim
  // windows recognize and mark the earlier segment "interrupted". Closeout runs before the resume, so the moment
  // always predates the resumed run's start header and sits inside the claim window; never now (later than the
  // real exit, possibly outside the window). Only this issue's session logs count (readTimelineInput's logs also
  // carry gate / prep logs, whose mtimes aren't the controller's alive moment); without a reliable moment (logs
  // pruned, mtime before the start or in the future, or a SIGTERM event already within 90s — a normal exit
  // recorded it) no event is written and the view stays "result unknown". The whole block sits in try/catch:
  // backfilling is observational data, a failure only warns and writes nothing, and startup must never be blocked.
  try {
    const mtimes = readTimelineInput(process.cwd(), s.issue)
      .logs
      .filter((l) => new RegExp(`^sandcastle-issue-${s.issue}-.+\\.log$`).test(l.name))
      .map((l) => l.mtimeMs);
    const started = deliveryStartMs(s.delivery);
    // 去重不能用 failureRecorded：它不看 at，同一 attempt 以前有过 SIGTERM 就会误判成已记录；controllerExitAt
    // 只认「at ≥ mtime − 90 秒」的旧事件。事件不带 notify：免得触发通知或待办；at 是过去的时刻却追加在文件
    // 末尾，events 从此不再严格按时间排序，cancelled 类的失败统计会多算这一条（口径可接受，#1200）。
    // The dedup must not use failureRecorded: it ignores at, so an earlier SIGTERM under the same attempt would
    // read as already recorded; controllerExitAt only honours events with at ≥ mtime − 90s. The event carries no
    // notify, so nothing is notified or queued; its at is a past moment appended at the file's end, so events are
    // no longer strictly time-ordered, and the cancelled class's failure stats count this one too (an acceptable
    // reading, #1200).
    const exitAt = controllerExitAt(mtimes, started, Date.now(), foreignEvents, s.issue, s.delivery);
    if (exitAt !== null && started !== null) {
      appendEvent({
        at: new Date(exitAt).toISOString(),
        issue: s.issue,
        delivery: s.delivery,
        attempt: s.attempt,
        phase: "interrupt",
        class: "cancelled",
        reason: REASON.controllerExited,
        durationMs: exitAt - started,
      });
    }
  } catch (e) {
    console.warn(t(`  ⚠ #${s.issue} 的接管中断事件没补：`, `  ⚠ The takeover interrupt event for #${s.issue} wasn't backfilled: `) + String(e));
  }
}
// 遗留服务容器回收（S07d、#317、ADR 0011）：拿到运行锁之后、ensureServices 起新容器之前，按 label 认出本仓库遗留的
// 服务容器并删掉。旧容器还挂在同一张项目网络上、用同样的 postgres / redis 别名，不删的话新沙箱按别名可能解析到旧
// 容器，新租户认证失败（#330 真实容器验证时发现）。没声明服务也要做：配置里已经去掉的服务对应的旧容器还挂在网络上。
// 拿到锁就没有别的活属主（acquireRunLock 的规则），leaseValid 按 false 传；owner 在别的主机上的没法判断死活，明确
// 报错退出，不和它共用项目网络（维护者评论；#628：两边都有 machineId 时先比它，本机改了主机名也照常回收）；
// podman ps 失败只警告继续（上面的 podmanProblem 已挡过完全不可用）。
// Stale service-container recovery (S07d, #317, ADR 0011): after the run lock and before ensureServices starts new
// containers, identify this repo's leftover service containers by label and remove them. The old ones stay on the same
// project network under the same postgres / redis aliases, and without this a new sandbox can resolve an alias onto an
// old container and the new tenant fails authentication (found during #330's real-container check). It runs even with
// no declared services: containers of services since dropped from the config still hang on the network. Holding the
// lock means no other live owner (acquireRunLock's rule), so leaseValid passes as false; an owner on another host can't
// be checked for life, so the run aborts with an explicit error instead of sharing the project network with it
// (maintainer comment; #628: with a machineId on both sides that's compared first, so a hostname change on this
// machine still recovers as usual); a failed podman ps only warns and continues (podmanProblem above already caught full unavailability).
if (!project.customSandbox) {
  const listed = listServiceContainers(trySh, process.cwd());
  if (listed === null) {
    console.warn(`  ⚠ ${t("podman 列不出服务容器，跳过遗留回收（不影响运行）。", "podman can't list service containers; stale recovery is skipped (the run is unaffected).")}`);
  } else {
    const stale = staleServiceContainers(listed, {
      repoHash: repoHash6(process.cwd()),
      self: `${process.pid}@${hostname()}`,
      now: Date.now(),
      // 拿到运行锁就说明本仓库没有别的活属主，别的 owner 一律算遗留。 / Holding the run lock means no other live owner in this repo; every other owner counts as stale.
      leaseValid: false,
    });
    // 属主在别的主机上（#628）：两边都有 machineId 时先比 machine（本机改了主机名也算同机），缺了才比 owner 里的 host。删不得也不能共用网络（那张网上的 postgres / redis 别名会指到它）。 / The owner is on another host (#628): with a machineId on both sides machine decides (a hostname change on this machine still counts as this machine), and only when it's missing does the host inside owner. It can't be removed and the network can't be shared (the postgres / redis aliases on it would point at it).
    const foreign = foreignServiceContainers(stale, { host: hostname(), machine: machineId() });
    if (foreign.length > 0) throw new Error(foreignServiceError(foreign, hostname()));
    for (const c of stale) await podmanRun(["rm", "-f", "-v", c.name]);
    if (stale.length > 0)
      console.log(t(
        `  🧹 已回收 ${stale.length} 个遗留服务容器：${stale.map((c) => c.name).join("、")}`,
        `  🧹 Reclaimed ${stale.length} stale service container(s): ${stale.map((c) => c.name).join(", ")}`,
      ));
  }
}
// 共享服务容器（S07b、#315、ADR 0011）：声明 isolation.services 时启动起一套共享容器（网络、label、就绪检查、管理员初始化都在
// ensureServices 里），起好就 trackContainer 登记，进程退出时统一 podman rm -f。internal 模式接出口网络；default 模式建
// sandpipe-svc-* 普通网络，沙箱也改接它——profile.ts 给 limitedPodman 的名字同用 process.cwd() 算，两边必须一致。失败直接抛，顶层退出码就是 1。
// ECS 沙箱例外（#543，ADR 0011 的 ECS 例外）：宿主机不起共享容器，服务是同任务辅助容器；runningServices 保持 undefined，
// 租户创建 / 删除和沙箱内可达检查（都挂在它上面）随之自动跳过。
// Shared service containers (S07b, #315, ADR 0011): with isolation.services declared, one shared set is started at startup (network,
// labels, readiness and admin init all live in ensureServices); each container is registered with trackContainer right after creation and
// removed with podman rm -f on process exit. Internal mode joins the egress network; default mode creates the plain sandpipe-svc-* network,
// which the sandbox joins too — profile.ts derives limitedPodman's name from process.cwd() as well, the two must agree. A failure throws: the top level turns it into exit code 1.
// The ECS sandbox is the exception (#543, ADR 0011's ECS exception): no shared containers on the host — services are same-task
// sidecars; runningServices stays undefined, so tenant create / drop and the in-sandbox reachability check (both hung off it) skip themselves.
let runningServices: RunningServices | undefined; // 留给 S07c（每个议题租户）：连接串和管理员密码从这里取 / Kept for S07c (per-ticket tenants): connection strings and admin passwords are read from here
{
  const services = project.isolation.services;
  if (hasDeclaredServices(services) && !ecsInfoOf(project.sandbox)) {
    runningServices = await ensureServices(podmanRun, {
      hostRepoPath: process.cwd(),
      services,
      networkMode: project.runPolicy.network?.mode ?? "default",
      onCreated: trackContainer,
    });
    // 只列 shared 容器（perTicket 的不起在这里）；有 perTicket 服务时注明它们按议题起。 / List shared containers only (perTicket ones don't start here); note perTicket services when declared.
    const shared = Object.keys(runningServices.containers);
    const perTicket = (["postgres", "redis"] as const).filter((k) => services[k]?.mode === "perTicket");
    let line: string;
    if (shared.length > 0) line = t(`  🐳 共享服务容器就绪：${shared.join("、")}，网络 ${runningServices.network}`, `  🐳 Shared service containers ready: ${shared.join(", ")}, network ${runningServices.network}`);
    else line = t(`  🐳 服务网络就绪：${runningServices.network}`, `  🐳 Services network ready: ${runningServices.network}`);
    if (perTicket.length > 0) line += t(`；perTicket 服务（${perTicket.join("、")}）每个议题单独起容器、交付结束删除`, `; perTicket services (${perTicket.join(", ")}) start one container per ticket, removed when the delivery ends`);
    console.log(line);
  }
}
// 每轮预检（#62 之二）量磁盘的路径：容器存储的 GraphRoot 启动时取一次（每轮都起 podman info 太贵），之后循环里复用。
// The paths the per-pass preflight (#62 part 2) measures: the container storage's GraphRoot is fetched once at startup (a podman info every pass would cost too much) and reused in the loop.
const containerStore = project.customSandbox ? null : containerStorePath();
/**
 * 宿主机磁盘检查（#388 第 6 项）：量当前目录和容器存储的 GraphRoot，阈值取 project.preflight.minFreeGb。
 * 启动警告和每轮预检两处共用，参数表只写这一份。
 * The host disk check (#388 item 6): measures the working directory and the container storage's GraphRoot, per
 * project.preflight.minFreeGb. Shared by the startup warning and the per-pass preflight; the argument list lives here once.
 */
function hostDiskProblems(): DiskResult[] {
  return diskProblems([process.cwd(), ...(containerStore ? [containerStore] : [])], project.preflight.minFreeGb * 1024 ** 3, machineAwareStatfs());
}
// 「量不到」的磁盘不挡运行（#62 上定的）：只在启动时警告这一次，循环里的预检只认「不够」。
// An unmeasurable disk doesn't block the run (decided on #62): warned only this once at startup; the loop's preflight counts only "low".
for (const d of hostDiskProblems()) {
  if (d.status === "unknown")
    console.warn(`  ⚠ ${t(`${d.path} 剩余空间量不到：${d.error}（不挡运行）`, `${d.path}: free space couldn't be measured: ${d.error} (doesn't block the run)`)}`);
}
// 项目有页面（探测到网页界面或配了 browser.pagePaths）却没配浏览器验收：启动就警告，不等改页面的议题留 PR 才发现。
// The project has pages (a detected web UI or browser.pagePaths set) but no browser check configured: warn at startup rather than when a page-changing ticket's PR is left open.
const facts = detectProject(process.cwd());
if ((project.browser.pagePaths.length > 0 || facts.webUi) && !DOC.hasBrowser)
  console.warn(`⚠ ${browserSetupWarning(manual("config", termLanguage()))}`);
// 项目有页面但门槛没跑浏览器 e2e（#1410）：和 doctor 的「浏览器 e2e」一项同一个函数、同一句文案（文案里带手册路径，所以放在
// setTermLanguage 之后）。只提醒，不是 enforce 模式的确认项；门槛跑了 e2e、没有页面、gate.script 抛错或回的不是字符串时没有这一行。
// Pages without browser e2e in the gate (#1410): the same function and text as doctor's "Browser e2e" row (the text carries the manual path, so this sits after
// setTermLanguage). A reminder only, not an enforce-mode confirmation; no line when the gate runs e2e, there are no pages, or gate.script throws or returns no string.
const e2e = e2eGateWarning(project, facts);
if (e2e.kind === "warn") console.warn(`⚠ ${e2e.text}`);
/** 打一行删掉了哪些孤儿容器。 / Print one line naming the orphan containers removed. */
function reportOrphans(removed: string[]) {
  if (removed.length === 0) return;
  console.log(
    t(
      `  🧹 删掉了本仓库上次运行留下的 ${removed.length} 个沙箱容器：${removed.join("、")}`,
      `  🧹 Removed ${removed.length} sandbox container(s) left by an earlier run of this repository: ${removed.join(", ")}`,
    ),
  );
}

/** 清一次 .sandcastle/logs（log-rotate.ts）：删过期 .log、按大小轮转 errors.log；出错只警告一行，不中断运行。 / Prune .sandcastle/logs once (log-rotate.ts): expired .log removed, errors.log rotated by size; a failure warns one line and never stops the run. */
function pruneLogDir() {
  try {
    const r = pruneLogs(".sandcastle/logs");
    if (r.removed.length > 0 || r.rotated.length > 0) {
      const rotated = r.rotated.length > 0 ? t("，errors.log 超过 10 MB 已轮转", "; errors.log over 10 MB rotated") : "";
      console.log(
        t(
          `  🧹 清理日志：删了 ${r.removed.length} 个超过 ${LOG_MAX_AGE_DAYS} 天的旧文件${rotated}`,
          `  🧹 Log cleanup: removed ${r.removed.length} file(s) older than ${LOG_MAX_AGE_DAYS} days${rotated}`,
        ),
      );
    }
  } catch (e) {
    console.warn(`  ⚠ ${t(`清理日志目录 .sandcastle/logs 失败：${errorLine(e)}`, `Failed to prune the logs directory .sandcastle/logs: ${errorLine(e)}`)}`);
  }
  // 验收产物（S08c，#260）按同一条过期线清理：删了东西才打一行，失败只警告（清单是证据，清不掉不挡运行）。
  // Browser-check artifacts (S08c, #260) are pruned on the same expiry line: log only when something went, and failures only warn (a manifest is evidence; failing to prune never stops the run).
  try {
    const removed = localArtifactStore(process.cwd()).prune();
    if (removed.length === 0) return;
    console.log(
      t(
        `  🧹 清理验收产物：删了 ${removed.length} 个超过 ${LOG_MAX_AGE_DAYS} 天的旧目录`,
        `  🧹 Artifact cleanup: removed ${removed.length} directories older than ${LOG_MAX_AGE_DAYS} days`,
      ),
    );
  } catch (e) {
    console.warn(`  ⠂ ${t(`清理验收产物目录 .sandcastle/artifacts 失败：${errorLine(e)}`, `Failed to prune the artifacts directory .sandcastle/artifacts: ${errorLine(e)}`)}`);
  }
}

if (process.env.SANDCASTLE_BASELINE === "1") {
  process.exitCode = (await runBaseline()) ? 0 : 1;
} else {
let idlePolls = 0;
// 调度轮连续因临时错误重试用完而跳过的轮数（#293 之二）：任一轮成功清零，到 SCHEDULE_FAIL_MAX 结束运行。
// The count of scheduling passes skipped consecutively because their transient retries ran out (#293 part 2): reset by any successful pass, ending the run at SCHEDULE_FAIL_MAX.
let scheduleFailures = 0;
// 调度轮连续碰到 GitHub 限流（EXTERNAL_QUOTA，#482）的轮数：和上面的临时错误分开计数，任一轮成功清零，
// 超过 SCHEDULE_QUOTA_FAIL_MAX（10）才结束运行。预检因限流失败也计入同一个计数（#488）：预检和调度轮交替时
// 不会一边清零一边计数、永远攒不到上限。
// The count of scheduling passes hitting a GitHub rate limit consecutively (EXTERNAL_QUOTA, #482): counted separately
// from the transient errors above, reset by any successful pass, ending the run only past SCHEDULE_QUOTA_FAIL_MAX (10).
// A preflight failing on a rate limit counts into the same counter (#488): alternating preflight and scheduling passes
// can't reset one side while the other counts, never reaching the cap.
let scheduleQuotaFailures = 0;
// 同类临时错误连续出现的计数（alerts.ts 的 transientAlert，#1015 的 decided 评论：只统计主循环的调度重试）：
// 调度轮重试时按 classifyFailure 的类别计数，fire 时发 transientRepeated；调度轮成功一次清零。
// The same-class transient-error count (alerts.ts's transientAlert; #1015's decided comment: the main loop's
// scheduling retries only): counted by classifyFailure's class across scheduling retries, firing transientRepeated;
// one successful scheduling pass clears it.
let transientState: { kind?: string; count: number } = { count: 0 };
// 控制器空转的连续轮数（alerts.ts 的 idleAlert，#1015）：范围内有可开工议题（ready > 0）却没开工的轮数，
// 到 IDLE_ALERT_N 发一次 controllerIdle；开工、ready 变 0（没活或空位满）都清零。
// The consecutive controller-idle passes (alerts.ts's idleAlert, #1015): passes with startable tickets in scope
// (ready > 0) but nothing started, firing controllerIdle once at IDLE_ALERT_N; starting work or ready dropping to 0
// (no work or all slots busy) clears it.
let idleCount = 0;
// 上一轮预检的问题文本（原因 + 处理方法拼成）：和这一轮相同就只打一行「预检仍未通过」不刷屏；从失败转为通过时打一行「预检通过」。下一个子议题会读这个状态。
// The previous pass's preflight problem text (reasons + fixes joined): identical to this pass's means a single "preflight still failing" line instead of a flood; a transition back to passing prints one "preflight passed" line. A later child ticket reads this state.
let preflightFailed: string | undefined;
// 磁盘告警上一轮的去重文本（alerts.ts，#397）：文本变了才发 diskLow。单独记、不复用 preflightFailed——
// 那是按全部预检问题的文本去重的，混着凭据 / 平台登录的问题，磁盘告警要只认自己。
// The disk alert's previous dedup text (alerts.ts, #397): diskLow goes out only when the text changes. Tracked
// separately from preflightFailed — that dedupes by the full preflight problem text, which mixes in credential and
// forge-login problems, while the disk alert must track only its own.
let lastDiskAlert: string | undefined;
// 当天 token 合计上一轮是否已到上限（alerts.ts，#397）：从没到变成到的那一轮发 budget。
// Whether today's token total was over the day cap last pass (alerts.ts, #397): budget goes out on the pass entering the cap.
let lastDayCapHit = false;
// forge 额度上一轮是否低于阈值（alerts.ts，#870）：从不低变成低的那一轮打 ⚠，低额度期间轮询间隔加倍。
// Whether the forge quota was under threshold last pass (alerts.ts, #870): ⚠ goes out on the pass entering low
// quota, and the poll interval doubles while low.
let lastQuotaLow = false;
// 低额度项里最早的 reset（Unix 秒，#891）：进入低额度那一轮从读到的额度里取最小 reset；之后的轮次读失败时，
// quotaLowAfterReadFail 拿它判断「时间是否已过 reset」——读失败往往正是额度耗尽触发的限流，reset 过了就该把
// lastQuotaLow 清回 false、让轮询回到原间隔。不低时清成 undefined（reset 只对低额度状态有意义）。
// The earliest reset among the low-quota entries (Unix seconds, #891): the smallest reset of the quota read on the
// pass that enters low quota; on later passes' failed reads quotaLowAfterReadFail uses it to decide whether the time
// is past the reset — a failing read is often the rate limiting triggered by the exhausted quota itself, so past the
// reset lastQuotaLow clears back to false and polling returns to the original interval. Cleared to undefined when not
// low (the reset only means something while the state is low).
let lastQuotaLowResetSec: number | undefined;
// 本轮实际用的轮询间隔（#870）：低额度期间加倍（POLL_INTERVAL_MS * 2），恢复后回到原值。空转文案的分钟数和
// 循环底部的 waitForSlotOrPoll 都用它，两处同源，不会一个说 2 分钟实际等 4 分钟。判断依据是 lastQuotaLow——
// 在 writeMetricsPass 里按本轮读到的额度更新，两处调用都在那之后，拿到的是本轮的状态。
// The poll interval this pass actually uses (#870): doubled while quota is low (POLL_INTERVAL_MS * 2), back to the
// original once recovered. Both the idle text's minute count and the loop-bottom waitForSlotOrPoll read it, so the
// two never diverge (saying 2 min while waiting 4). It reads lastQuotaLow — updated from the quota read this pass
// inside writeMetricsPass, and both call sites run after that, so they see this pass's state.
const pollIntervalMs = (): number => (lastQuotaLow ? POLL_INTERVAL_MS * 2 : POLL_INTERVAL_MS);
let everStarted = false; // 这次运行开工过议题没有 / whether this run ever started a ticket
// 结束方式（#398 的 exited 通知）：SANDCASTLE_ONLY 的议题都交给人时是 "only"，正常走完循环是 undefined
//（再按 everStarted 分「全部完成 / 空转」）。 / How the run ended (the exited notice, #398): "only" when every
// SANDCASTLE_ONLY ticket is with a human, undefined for the normal loop end (everStarted then splits done / idle).
let endedBy: "only" | undefined;
// 上一次回滚扫描（#1319）见过的 BASE_REF 头 sha：相同就跳过重扫（rev-parse 便宜、git log 不便宜）。
// 失败的轮不更新它，下一轮自然重试；undefined 表示本进程还没扫过。
// The BASE_REF head sha the last revert scan (#1319) saw: unchanged skips a rescan (rev-parse is cheap, git log
// isn't). Failed passes don't update it, so the next pass retries naturally; undefined means this process never
// scanned yet.
let lastRevertScanHead: string | undefined;
/**
 * 写一份指标快照（#395）：collectMetrics 按设计缺文件坏行都不抛，这里再兜一层 try/catch 兜住意料外的读错，
 * 只警告、不挡调度（writeMetrics 内部对写失败同样只警告）。指标和队列快照各自兜各自的错（#912）：collectMetrics
 * 抛错时快照照样写。
 * Write one metrics snapshot (#395): collectMetrics by design never throws on missing files or broken lines; an extra
 * try/catch backs up unexpected read errors, warning only and never blocking scheduling (writeMetrics itself also only
 * warns on write failures). Metrics and the queue snapshot each catch their own failure (#912): a throwing
 * collectMetrics doesn't stop the snapshot from being written.
 */
function writeMetricsPass(): void {
  writeSnapshotsSeparately(
    () => {
      // 顺带读一次 forge 的 API 额度（#869；rate_limit 接口本身不扣额度）：读失败只警告一行，快照照常写、不带 quota
      // （ADR 0009：指标是派生视图，forge 不实现 rateLimit 时 q.value 本来就是 undefined）。
      // Also read the forge's API quotas once (#869; the rate_limit call itself spends none): a read failure only warns
      // one line, and the snapshot is still written without quota (ADR 0009: metrics are a derived view; a forge without
      // rateLimit simply yields undefined here).
      const q = attempt(() => forge.rateLimit?.());
      if (!q.ok) {
        // 读失败不等于状态永远不变（#891）：低额度期间最早的 reset 已过、读还是失败时（gh 的限流常常正是额度耗尽
        // 触发的），quotaLowAfterReadFail 判定恢复，把 lastQuotaLow 清回 false、轮询回到原间隔——一直读不到值就
        // 永远走不到 else if 里的恢复分支。没过 reset、reset 未知时保持原状。恢复判定只动状态，警告照打。
        // A failed read isn't a frozen state (#891): while low, with the earliest reset past and the read still failing
        // (gh's rate limiting is often triggered by the exhausted quota itself), quotaLowAfterReadFail decides this is
        // recovery and clears lastQuotaLow back to false, returning the poll to its original interval — never reaching
        // the else-if branch means never recovering there. Before the reset or with an unknown reset the state is kept.
        // The recovery decision only touches state; the warning prints as before.
        if (!quotaLowAfterReadFail(lastQuotaLow, lastQuotaLowResetSec, Date.now())) {
          lastQuotaLow = false;
          lastQuotaLowResetSec = undefined;
        }
        console.warn(t("  ⚠ 读 forge API 额度失败：", "  ⚠ Couldn't read the forge API quota: ") + q.out.slice(0, 300));
      } else if (q.value !== undefined) {
        // 低额度判定用本轮读到的额度（#870）：从不低变成低的那一轮打一行 ⚠（逐项写剩余 / 上限、何时重置），
        // 恢复后再进入会再打；打 ⚠ 不发通知（新增通知事件要动配置的取值集合，属另一项改动）。读失败或 forge
        // 没实现 rateLimit 时 lastQuotaLow 保持上一轮的状态——没有数据不当作恢复，也不误加倍轮询（读失败的恢复
        // 由上面的 quotaLowAfterReadFail 处理，#891）。
        // The low-quota verdict uses the quota read this pass (#870): ⚠ goes out on the pass entering low quota
        // (per entry: remaining/limit and the reset time), and re-entering after recovery sends again; the ⚠ is
        // terminal-only (a new notification event would touch the config's value set — a separate change). On a failed
        // read or a forge without rateLimit lastQuotaLow keeps last pass's state — no data is neither recovery nor a
        // reason to double the poll (a failed read's recovery is quotaLowAfterReadFail's call above, #891).
        const low = quotaLow(q.value);
        const lowItems = q.value.filter((x) => low.includes(x.resource));
        if (quotaAlert(lastQuotaLow, low)) {
          const items = lowItems
            .map((x) => t(`${x.resource} ${x.remaining}/${x.limit}（${clockHHMM(x.reset)} 重置）`, `${x.resource} ${x.remaining}/${x.limit} (resets at ${clockHHMM(x.reset)})`))
            .join(t("、", ", "));
          console.warn(t(`  ⚠ forge 额度低于 10%：${items}`, `  ⚠ Forge quota under 10%: ${items}`));
        }
        lastQuotaLow = low.length > 0;
        // 记下低额度项里最早的 reset（#891）：之后的轮次读失败时判恢复用。不低时清 undefined；reset 不是有限数
        // 的项不参与（earliestReset 过滤，#902），全不合法时 undefined 同「reset 未知」。
        // Record the earliest reset among the low entries (#891): later passes' failed reads use it to judge recovery.
        // Cleared to undefined when not low; entries with a non-finite reset don't join (earliestReset filters, #902),
        // and undefined when none is valid reads as an unknown reset.
        lastQuotaLowResetSec = low.length > 0 ? earliestReset(lowItems) : undefined;
      }
      writeMetrics(process.cwd(), collectMetrics(process.cwd(), new Date(), { queued: lastQueued, quota: q.ok ? q.value : undefined }));
    },
    () => {
      // 队列快照（#687）：调度后的轮次和空位全满、没有调度的轮次都会走到这里。空位全满那一轮没有新判定，用
      // refreshRunning 沿用上一轮的 tickets（running 集合里的议题改成 running、去掉原因）并更新 at；还没有上一轮时
      // 只写 running 的议题。没调 plan 的轮次（空位全满）沿用上一轮快照（quiet 探测在 plan 里就不记录，更不会
      // 碰这里）。写失败 writeQueueSnapshot 内部只警告；这里的 try/catch 兜 refreshRunning 的意外读错，
      // 指标已写完、两边互不影响（#912 起快照挪出指标的 try/catch，各自兜各自的错）。
      // The queue snapshot (#687): both the after-scheduling pass and the slots-all-taken, nothing-scheduled pass come
      // through here. The slots-all-taken pass judged nothing, so refreshRunning carries the previous snapshot's tickets
      // over (tickets in the running set turn running, reasons dropped) and updates at; without a previous snapshot only
      // the running tickets go in. Passes that never called plan keep last pass's snapshot (quiet
      // probes already skip recording inside plan, let alone reaching here). Write failures only warn inside
      // writeQueueSnapshot; this try/catch backs up unexpected errors from refreshRunning — the metrics are already
      // written and the two never touch each other (since #912 the snapshot sits outside the metrics try/catch, each
      // catching its own failure).
      // 标题从 running Map 取（#1110）：占位议题的空串经 || 丢掉、不写进快照。写盘前套 carrySince（#1196 之一）：
      // runningSince 沿用上一份写出去的快照、首次出现取本份 at，控制台交付核对才有稳定基准；lastQueueSnapshot
      // 不动（上面注释的口径），lastWrittenQueue 记下写出去的那份。
      // / Titles come from the running Map (#1110): empty ones (placeholder tickets) drop through || and stay out
      // of the snapshot. carrySince wraps the write (#1196's part one): runningSince carries over from the
      // previously written snapshot, this snapshot's at when first seen — the console's delivery cross-check keeps
      // its stable baseline; lastQueueSnapshot stays untouched (the rule above) while lastWrittenQueue remembers
      // what went out.
      const refreshed = carrySince(refreshRunning(lastQueueSnapshot, running.keys(), new Date(), (id) => running.get(id)?.title || undefined), lastWrittenQueue);
      lastWrittenQueue = refreshed;
      writeQueueSnapshot(process.cwd(), refreshed);
    },
    (e) => console.warn(t("  ⚠ 算指标快照失败：", "  ⚠ Couldn't compute the metrics snapshot: ") + String(e).slice(0, 300)),
    (e) => console.warn(t("  ⚠ 算队列快照失败：", "  ⚠ Couldn't build the queue snapshot: ") + String(e).slice(0, 300)),
  );
  // 扫回滚记录（#1319，工厂总览二）：BASE_REF 头没变就跳过，变了才重扫并原子写 reverts.json。git 失败只
  // 警告、旧文件不动、不影响调度（同上面两份快照的口径，ADR 0009 派生视图、ADR 0018 控制台只读控制进程
  // 写下的文件，跑 git 放在控制器）；意外的写错也兜住，轮次照常走完。
  // Scan the revert records (#1319, factory-overview part 2): an unchanged BASE_REF head skips the pass, a moved
  // head rescans and atomically rewrites reverts.json. Git failures only warn, leave the old file, and never block
  // scheduling (the same rule as the two snapshots above, ADR 0009's derived view and ADR 0018's console that only
  // reads files the control process wrote — running git lives in the controller); unexpected write errors are caught
  // too, and the pass still completes.
  try {
    const scan = scanReverts(process.cwd(), BASE_REF, lastRevertScanHead);
    if (scan.ok) lastRevertScanHead = scan.head;
    else console.warn(t("  ⚠ 扫描回滚记录失败，沿用旧文件：", "  ⚠ Couldn't scan the revert records, keeping the old file: ") + scan.out.slice(0, 300));
  } catch (e) {
    console.warn(t("  ⚠ 写回滚记录失败，沿用旧文件：", "  ⚠ Couldn't write the revert records, keeping the old file: ") + String(e).slice(0, 300));
  }
  // 写工厂快照（#1378，工厂总览六-1）：列带 picked 的议题、读事件，算出本项目当前的卡住 / 待审和轮询间隔，原子写
  // board-forge.json，工厂总览只读它（ADR 0018）。写在 writeMetricsPass 而不是 plan 里：quiet 探测一轮跑多次、空位
  // 全满的轮次又不调 plan，写在这里才是每轮一次。列议题 / 读事件 / 构造抛错只警告、不写盘、沿用旧文件（旧了读端
  // 按时刻判过期），写盘失败它自己警告；不影响本轮其他动作。
  // Write the factory snapshot (#1378, factory overview part 6-1): list the picked issues, read the events, work out
  // this project's current stuck / review tickets and poll interval, and atomically write board-forge.json, which the
  // factory overview only reads (ADR 0018). It lives in writeMetricsPass, not plan: quiet probes run plan many times
  // a pass and slots-all-full passes never call plan, so only here is it once per pass. A throw from listing, reading
  // events, or building only warns, writes nothing, and keeps the old file (once stale the reader ages it out by its
  // timestamp), and a write failure is warned about inside; the rest of the pass is unaffected.
  writeBoardForgePass({
    listPicked: () => listIssues([LABEL.picked]),
    events: () => readEvents(process.cwd()),
    root: process.cwd(),
    now: Date.now,
    pollIntervalMs,
    labels: LABEL,
    warn: (e) => console.warn(t("  ⚠ 写工厂快照失败，沿用旧文件：", "  ⚠ Couldn't write the factory snapshot, keeping the old file: ") + String(e).slice(0, 300)),
  });
}
for (let pass = 1; ; pass++) {
  // #875 优雅退出：停领中不再 schedule——等 running 里除 ciWaiting 外的议题清空（ciWaiting 只是等 forge 检查，
  // 回来照常续落地）且 PR 验收会话结束后调 drained() 按第一次信号的退出码退出；没等空就轮询，下一轮再看。
  // The #875 graceful stop: no more scheduling while draining — wait until every ticket in running except
  // ciWaiting (those only await forge checks and resume landing on return) is gone and the PR-acceptance session
  // has ended, then drained() exits with the first signal's code; undrained, poll and look again next pass.
  if (stopClaiming) {
    const inProgress = [...running.keys()].filter((id) => !ciWaiting.has(id));
    if (inProgress.length === 0 && !acceptRunning) drained();
    await waitForSlotOrPoll(pollIntervalMs());
    continue;
  }
  // 日志轮转（#155）：每轮开头清一次（删过期 .log、按大小轮转 errors.log），失败只警告、不挡这一轮。
  // Log rotation (#155): prune at the top of each pass (expired .log removed, errors.log rotated by size); a failure only warns and never blocks the pass.
  pruneLogDir();
  // 每轮读一次 .sandcastle/models.json，不管有没有空位：改了配置不用重启，下一轮生效（#43：空位全满时也要读）。
  // Read .sandcastle/models.json every pass whether or not a slot is free: config changes apply next pass without a restart (#43: read even when every slot is taken).
  reloadModels();
  // 每轮重读范围文件 only.txt（#874）：改范围不用重启，下一轮生效；空位全满时也读（同 reloadModels 的理由）。
  // Re-read the scope file only.txt every pass (#874): scope changes apply next pass without a restart; read even when every slot is taken (same reason as reloadModels).
  reloadOnly();
  // 路径按实际读的写（设了 SANDCASTLE_PROJECT_DIR 时不是 .sandcastle/），相对当前目录。 / Show the path actually read (not .sandcastle/ when SANDCASTLE_PROJECT_DIR is set), relative to cwd.
  if (projectDocChanged()) {
    const file = relative(process.cwd(), projectDocPath());
    console.warn(t(`  ⚠ ${file} 已变更，需重启 sandpipe 才生效`, `  ⚠ ${file} changed; restart sandpipe for it to take effect`));
  }
  // 每日待办汇总（#700）：每轮都判一次到点，放在 if 之前——空位全满的分支也要走到，放进 if 会被预检失败的
  // continue 跳过一轮；到点判定、去重和落盘都在 digest.ts 的纯函数里，这里只注入依赖。gather 同步调 forge、
  // notify 是异步重试，都用 void 不阻塞循环；发过没发，下一轮自己看 digest.json 和模块内存。
  // The daily to-do digest (#700): the due check runs every pass, before the if — the all-slots-taken branch must
  // reach it too, and inside the if a preflight continue would skip a pass; the due check, dedup and persistence all
  // live in digest.ts's pure functions, this only injects the deps. gather calls the forge synchronously and notify
  // retries asynchronously; both go through void so the loop never blocks, and the next pass reads digest.json and
  // the in-memory copy to see whether it already went out.
  const digestNow = Date.now();
  void maybeSendDigest({
    at: project.notify.digestAt,
    now: digestNow,
    root: process.cwd(),
    gather: () => gatherTodoInput(forge, project.labels, process.cwd(), digestNow, SCOPE),
    notify: notifier,
    warn: console.warn,
  });
  if (busy() < MAX_PARALLEL) {
    const now = new Date().toLocaleString();
    console.log(t(`\n=== 调度 ${pass}（${now}，${busy()}/${MAX_PARALLEL} 个空位已占）===\n`, `\n=== Pass ${pass} (${now}, ${busy()}/${MAX_PARALLEL} slots taken) ===\n`));
    // 每轮调度前预检（#62 之二）：平台登录、Claude 凭据、磁盘。失败时这一轮不开任何新会话（prep / implement 都不开）——schedule 一开头就 fetch，凭据失效会让整个运行崩掉；不打 stuck、不算空转，已在跑的议题不受影响。
    // The preflight before each pass (#62 part 2): forge login, Claude credentials, disk. A failure means no new sessions this pass (neither prep nor implement) — schedule fetches first, and dead credentials would crash the whole run; no stuck label, no idle counting, already-running tickets are unaffected.
    // 会话中途认证失效的标志（#62 之三）先看能不能清：凭据换过或等满 30 分钟就清掉（prep 置的标志没有 onUp 去清，靠这里）；还在的话并进预检问题，同样暂停开新会话。
    // First see whether the mid-session auth-failure flag (#62 part 3) can be cleared: gone once the credentials changed or the 30 minutes elapsed (a flag set by prep has no onUp; this is what clears it); while set it joins the preflight problems and pauses new sessions the same way.
    if (agentAuthDown !== undefined && authRecovered(agentAuthDown, credentialsFingerprint(), Date.now())) agentAuthDown = undefined;
    // 磁盘结果先存局部变量再交给预检：alerts.ts 的 diskLow 告警用同一份结果拼去重文本，不重量一遍。
    // The disk results go into a local first, then to the preflight: alerts.ts's diskLow alert builds its dedup text from the same results instead of measuring again.
    let passDisk: DiskResult[] = [];
    const problems = preflightProblems({
      checkAccess: () => forge.checkAccess(),
      missingCredentials,
      disk: () => {
        passDisk = hostDiskProblems();
        return passDisk;
      },
    });
    if (agentAuthDown !== undefined) problems.push({ reason: authReasonLine(agentAuthDown.reason), fix: authFixLine() });
    // 当天 token 合计到上限（#152）也并进预检问题：本轮不调度、不打 stuck、不算空转，过了本地 0 点下一轮自然恢复（恢复的那轮打「预检通过」）。
    // reason 用固定文本、不放已用 / 上限这类会变的数字：preflightFailed 按文本去重，带数字会每轮重打一遍。
    // The day token cap reached (#152) joins the preflight problems too: no scheduling this pass, no stuck label, no idle counting, and the next pass after local midnight recovers on its own (printing "preflight passed" above).
    // The reason is fixed text without varying numbers like the spend or the cap: preflightFailed dedupes by text, and numbers would re-print every pass.
    const dayHit = dayCapHit() !== undefined;
    if (dayHit) {
      problems.push({
        reason: t("当天 token 合计已到上限（spendLimit.dayTokens），本地 0 点后恢复", "Today's token total is over the day cap (spendLimit.dayTokens); it recovers after local midnight"),
        fix: t("等到次日，或调大 spendLimit.dayTokens", "Wait until tomorrow, or raise spendLimit.dayTokens"),
      });
    }
    // 「需要人管」的运行级告警（#397，alerts.ts）：判断放在预检 continue 之前——磁盘不足、当天上限正是预检
    // 不通过的原因，那一轮也要能发出去；两类都不带 issue（不属于某个议题）。
    // Run-level "needs a human" alerts (#397, alerts.ts): decided before the preflight continue — low disk and the
    // day cap are exactly what fails the preflight, so their passes must still send; neither carries an issue (no ticket).
    const diskText = diskAlertText(passDisk);
    const diskReason = diskAlert(lastDiskAlert, diskText);
    if (diskReason !== undefined) void notifier({ event: "diskLow", reason: diskReason });
    lastDiskAlert = diskText; // 问题消失时置回 undefined，下次再出现会再发 / undefined again once the problem is gone, so the next appearance sends again
    if (dayCapAlert(lastDayCapHit, dayHit)) void notifier({ event: "budget", reason: M.notifyDayCap });
    lastDayCapHit = dayHit;
    // 催办扫描（#1011，ADR 0020）：每轮一次，和磁盘 / 预算告警放在一起——同样是预检 continue 之前，预检失败的
    // 轮也要能催。到期的 stuck / prAwaitingMerge 照常经 notifier 发出（decide 会更新催办条目，下一窗从催办时刻起算
    // 24 小时）；「仍未处理」问 stillOpen：stuck 看 stuckSeen、prAwaitingMerge 看 prOpenSeen（#1015，都是上一轮调度
    // 拉到的列表里还带不带对应标签，plan 里现算、不为这件事多调 forge），还没跑过调度拿不到信息时按仍未处理。
    // PR 合并、议题关闭后标签被摘，下一轮不在集合里、按已处理，催办条目随之删除。状态层失败（读写
    // notify-state.json）都只在函数里警告、不抛，不挡调度循环。
    // The reminder scan (#1011, ADR 0020): once per pass, next to the disk / budget alerts — also before the preflight
    // continue, so a pass failing its preflight can still remind. Due stuck / prAwaitingMerge entries go out through
    // notifier as usual (decide updates the tracking entry, so the next window is 24 hours from the reminder); "still
    // unhandled" is what stillOpen says: stuck reads stuckSeen and prAwaitingMerge reads prOpenSeen (#1015) — both ask
    // whether the previous pass's listing still shows the matching label (computed in plan, no extra forge call for
    // this); before the first listing there is no information and it counts as unhandled. Once the PR merges or the
    // ticket closes the label comes off, the next pass misses it from the set and it counts as handled, deleting the
    // tracking entry. State-layer failures (reading or writing notify-state.json) only warn inside the functions and
    // never throw, so the scheduling loop is never blocked.
    const reminders = dueReminders(readNotifyState(process.cwd()), Date.now(), project.notify, (event, issue) => (event === "stuck" ? stuckSeen === undefined || stuckSeen.has(issue) : prOpenSeen === undefined || prOpenSeen.has(issue)));
    writeNotifyState(process.cwd(), reminders.state);
    for (const d of reminders.due) void notifier(d);
    if (problems.length > 0) {
      // 当天上限撞上的那一轮（#907）也写队列快照：沿用上一轮 tickets，除 running 以外的候选记 limit，让控制台
      // （#688）能看到这轮没开工的原因；用 dayHit 判断，纯磁盘不足、认证失败这类问题轮不写。不赋回
      // lastQueueSnapshot——过了 0 点恢复后 limit 不能被 refreshRunning 延续下去。写失败 writeQueueSnapshot 自己
      // 只警告、不抛，不用再套 try/catch。
      // The pass that hit the day cap (#907) writes the queue snapshot too: the previous snapshot's tickets carry over
      // and every non-running candidate records limit, so the console (#688) can see why this pass started nothing;
      // decided by dayHit — passes failing on low disk or auth alone don't write. Not assigned back to
      // lastQueueSnapshot: after past-midnight recovery, limit must not be carried forward by refreshRunning.
      // writeQueueSnapshot only warns and never throws on its own failure, so no extra try/catch here.
      // 标题同样从 running Map 取（#1110），沿用的旧 title 由 markLimit 自己保留。写盘前同样套 carrySince（#1196
      // 之一）：lastQueueSnapshot 仍不赋回（#907，过了 0 点恢复后 limit 不能被 refreshRunning 延续下去），但
      // lastWrittenQueue 要记——它镜像的是文件内容，不记的话下一轮的 runningSince 沿用基准就断了。
      // / Titles come from the running Map likewise (#1110); carried old titles are kept by markLimit itself.
      // carrySince wraps the write likewise (#1196's part one): lastQueueSnapshot is still never assigned back
      // (#907 — after past-midnight recovery, limit must not be carried forward by refreshRunning), but
      // lastWrittenQueue must remember — it mirrors the file, and skipping it would break the next pass's
      // runningSince carry baseline.
      if (dayHit) {
        const limited = carrySince(markLimit(lastQueueSnapshot, running.keys(), new Date(), (id) => running.get(id)?.title || undefined), lastWrittenQueue);
        lastWrittenQueue = limited;
        writeQueueSnapshot(process.cwd(), limited);
      }
      // 预检里的 GitHub 限流（#488）不是配置问题：不打 ⛔、不给 gh auth 建议，改走调度轮同一个限流计数
      // （quotaStep 步进、quotaBackoffMs 退避、超过 SCHEDULE_QUOTA_FAIL_MAX 才结束运行），打一行 ⚠ 写明第几次、
      // 等几分钟。不记失败事件（只调度轮记，保持 #482 的行为）、不动 preflightFailed（限流过了不需要「预检通过」一行）。
      // 用 sleepUntil 真等满退避：waitForSlotOrPoll 会被跑完的议题提前唤醒，限流没恢复就再撞一次，计数比退避消耗得快。
      // 夹着别的预检问题（磁盘不足之类）时也先按限流退避——那些问题不带 quota，下一轮没有限流时会照常 ⛔ 报出来。
      // A GitHub rate limit among the preflight problems (#488) isn't a configuration problem: no ⛔ and no gh auth
      // advice — it goes through the scheduling pass's same rate-limit count (quotaStep for stepping, quotaBackoffMs for
      // the backoff, ending the run only past SCHEDULE_QUOTA_FAIL_MAX) and prints one ⚠ line naming the streak and the
      // minutes to wait. No failure event (only the scheduling pass records one, keeping #482's behavior) and no touching
      // preflightFailed (once the limit clears there is no "preflight passed" line to print). sleepUntil waits the backoff
      // out for real: waitForSlotOrPoll gets woken early by finished tickets, hitting the limit again before it recovers
      // and burning the count faster than the backoff. Other preflight problems riding along (low disk and the like) still
      // back off with the limit — they don't carry quota and get their ⛔ lines on a later pass without one.
      const quotaProblem = problems.find((p) => p.quota);
      if (quotaProblem !== undefined) {
        const step = quotaStep(scheduleQuotaFailures);
        if (step.stop)
          throw new Error(
            t(
              `GitHub 限流连续 ${SCHEDULE_QUOTA_FAIL_MAX} 轮，结束运行：`,
              `A GitHub rate limit has lasted ${SCHEDULE_QUOTA_FAIL_MAX} passes in a row; ending the run: `,
            ) + quotaProblem.reason.slice(0, 200),
          );
        scheduleQuotaFailures = step.next;
        const waitMs = quotaBackoffMs(scheduleQuotaFailures, POLL_INTERVAL_MS);
        // 和调度轮的限流跳过一致：不计入 idlePolls、不动 everStarted、不发 notifier（要通知另开一个议题）。
        // Same as the scheduling pass's rate-limit skip: no idlePolls counting, no touching everStarted, no notifier (a notice would be its own ticket).
        console.warn(
          t(
            `  ⚠ 预检碰到 GitHub 限流，本轮不开新会话（连续 ${step.next}/${SCHEDULE_QUOTA_FAIL_MAX}），等 ${Math.round(waitMs / 60_000)} 分钟再试：`,
            `  ⚠ The preflight hit a GitHub rate limit; no new sessions this pass (${step.next}/${SCHEDULE_QUOTA_FAIL_MAX} in a row); retrying in ${Math.round(waitMs / 60_000)} minutes: `,
          ) + quotaProblem.reason,
        );
        await sleepUntil(Date.now() + waitMs, drainRecheck, drainWake.signal);
        continue;
      }
      const text = problems.map((p) => `${p.reason}\n${p.fix}`).join("\n");
      if (text !== preflightFailed)
        for (const p of problems) {
          console.log(t(`  ⛔ 预检未通过，本轮不开新会话：${p.reason}`, `  ⛔ Preflight failed; no new sessions this pass: ${p.reason}`));
          console.log(t(`     处理：${p.fix}`, `     Fix: ${p.fix}`));
        }
      else console.log(t("  ⛔ 预检仍未通过，本轮不开新会话", "  ⛔ Preflight still failing; no new sessions this pass"));
      preflightFailed = text;
      await waitForSlotOrPoll(POLL_INTERVAL_MS);
      continue;
    }
    if (preflightFailed !== undefined) {
      console.log(t("  ✔ 预检通过，继续调度", "  ✔ Preflight passed; resuming scheduling"));
      preflightFailed = undefined;
    }
    // 调度轮撞上临时错误（列 prepped 议题、查 PR 状态等 forge 读调用的 HTTP 504 之类）整轮退避重跑（#293 之一）：
    // 每轮重新查询，prepTried 和 running.has 防重复 prep / 重复开工。等待包在 withHost 外面——重试的 sleep 发生在
    // withHost(schedule) 返回之后、不持宿主机锁，进行中的落地 / 合并不会被卡住；schedule 开头 gitRemoteOrThrow 的
    // fetch 自己还有一层 REMOTE_RETRY_WAITS_MS 重试（约 33 分钟），外面这层会叠加等待，不改它。
    // The scheduling pass reruns whole on a transient error (an HTTP 504 from forge reads like listing prepped tickets
    // or checking PR state), backing off per TRANSIENT_RETRY_WAITS_MS (#293 part 1): every pass re-queries, and
    // prepTried plus running.has prevent duplicate prep / duplicate starts. The waits sit outside withHost — a retry's
    // sleep happens after withHost(schedule) returns, holding no host lock, so landings / merges in progress aren't
    // stalled; the fetch at the top of schedule (gitRemoteOrThrow) already has its own REMOTE_RETRY_WAITS_MS layer
    // (~33 minutes) that this outer layer stacks on — left as is.
    let r: ScheduleResult;
    try {
      r = await retryTransient(t("调度", "scheduling"), () => withHost(schedule), {
        // 每次整轮重跑记一条不带议题号的 transient 事件（S09b，#274 的序号先例；recordIssueFailure 要求议题号，不用）。
        // Each whole-pass rerun records one ticket-less transient event (the ordinal precedent of S09b, #274; recordIssueFailure needs a ticket, so not that).
        onRetry: (n, e) => {
          appendEvent(failureEventFor(e, { phase: "schedule", class: "transient", retry: n }));
          // 同类临时错误计数（#1015 的 decided 评论：只统计调度重试）：类别取 classifyFailure 的 reason、不按错误
          // 原文（原文带着会变的 id 和时刻）；连续 TRANSIENT_ALERT_N 次同类发一条 transientRepeated——错误出在
          // 调度层、不属于某个议题，不带 issue；原文片段先截 200 再脱敏。
          // The same-class transient count (#1015's decided comment: scheduling retries only): the class is
          // classifyFailure's reason, never the raw error text (it carries varying ids and timestamps);
          // TRANSIENT_ALERT_N in a row of one class sends one transientRepeated — the failure sits in the scheduling
          // layer and belongs to no ticket, so no issue; the raw snippet is sliced to 200 first, then redacted.
          const cls = classifyFailure(e, { phase: "schedule" });
          const ta = transientAlert(transientState, cls.reason);
          transientState = ta.state;
          if (ta.fire)
            void notifier({
              event: "transientRepeated",
              reason: `${M.notifyTransientRepeated(cls.reason, ta.state.count)}\n${redactKnown(errorLine(e).slice(0, 200))}`,
            });
        },
      });
    } catch (e) {
      // GitHub 限流（EXTERNAL_QUOTA，含 already exceeded）先于 TRANSIENT 判断（#482）：短时限流不该结束运行，
      // 本轮当空转跳过、按连续次数翻倍封顶的退避再试（#488），连续超过 SCHEDULE_QUOTA_FAIL_MAX 轮才退出；夹着
      // timed out 之类 TRANSIENT 认得的词的限流文案也走这里，不被 3 轮的临时错误上限先截走。
      // A GitHub rate limit (EXTERNAL_QUOTA, already exceeded included) is decided before TRANSIENT (#482): a short-lived
      // limit must not end the run — this pass is skipped like an idle one and retried after a backoff that doubles per
      // consecutive hit and caps out (#488), and only SCHEDULE_QUOTA_FAIL_MAX consecutive passes end it; rate-limit wording
      // wrapping words TRANSIENT knows (timed out) also lands here instead of being cut off by the 3-pass transient cap first.
      const quota = schedulePassQuota(e, scheduleQuotaFailures);
      if (quota !== undefined) {
        // 不传 class：classifyFailure 会把命中 EXTERNAL_QUOTA 的错误归 resource（reason 是外部额度）。
        // No class passed: classifyFailure sorts an EXTERNAL_QUOTA hit as resource (reason is the external quota).
        appendEvent(failureEventFor(e, { phase: "schedule" }));
        if (quota.stop)
          throw new Error(
            t(
              `GitHub 限流连续 ${SCHEDULE_QUOTA_FAIL_MAX} 轮，结束运行：`,
              `A GitHub rate limit has lasted ${SCHEDULE_QUOTA_FAIL_MAX} passes in a row; ending the run: `,
            ) + errorLine(e).slice(0, 200),
          );
        scheduleQuotaFailures = quota.next;
        // 退避随连续次数翻倍、封顶 QUOTA_BACKOFF_CAP_MS（#488）：空位全空时一轮约一个调度间隔，固定等一个间隔
        // 10 轮只扛约 10 分钟；用 sleepUntil 真等满——waitForSlotOrPoll 会被跑完的议题提前唤醒，计数比退避消耗得快。
        // 例外只有停领（drainWake，#891）：要退出了就不必把退避等完。
        // The backoff doubles per consecutive hit, capped at QUOTA_BACKOFF_CAP_MS (#488): a pass takes about one
        // scheduling interval when all slots are free, so a flat one-interval wait covers only ~10 minutes in 10 passes;
        // sleepUntil waits it out for real — waitForSlotOrPoll gets woken early by finished tickets, burning the count faster than the backoff.
        // The only exception is the drain (drainWake, #891): once exiting, the backoff needn't be sat out.
        const waitMs = quotaBackoffMs(scheduleQuotaFailures, POLL_INTERVAL_MS);
        // 和 TRANSIENT 跳过一致：不计入 idlePolls、不动 everStarted、不发 notifier（要通知另开一个议题）。
        // Same as a TRANSIENT skip: no idlePolls counting, no touching everStarted, no notifier (a notice would be its own ticket).
        console.warn(
          t(
            `  ⚠ 调度轮碰到 GitHub 限流，本轮跳过（连续 ${quota.next}/${SCHEDULE_QUOTA_FAIL_MAX}），等 ${Math.round(waitMs / 60_000)} 分钟再试：`,
            `  ⚠ The scheduling pass hit a GitHub rate limit; skipping this pass (${quota.next}/${SCHEDULE_QUOTA_FAIL_MAX} in a row); retrying in ${Math.round(waitMs / 60_000)} minutes: `,
          ) + errorLine(e).slice(0, 200),
        );
        await sleepUntil(Date.now() + waitMs, drainRecheck, drainWake.signal);
        continue;
      }
      // 非临时错误照旧立刻抛出结束运行。 / A non-transient error still throws straight out to end the run.
      if (!TRANSIENT.test(String((e as { stderr?: unknown }).stderr || e))) throw e;
      // 重试用完记一条（不带 retry）。 / Attempts exhausted: record one line (no retry).
      appendEvent(failureEventFor(e, { phase: "schedule", class: "transient" }));
      // 连续 SCHEDULE_FAIL_MAX 轮都因临时错误失败才把错误抛出去结束运行（退出码 1、crashed 通知由 cli 照旧处理，
      // 一直运行模式下也一样）；没到就本轮当空转跳过：等一个调度间隔再试，不计入 idlePolls、不动 everStarted
      // （#293 之二）。一轮失败最长约 21 分钟重试加 schedule 开头 fetch 自带的一层等待，3 轮至少一个多小时。
      // Only after SCHEDULE_FAIL_MAX passes fail consecutively from transient errors is the error thrown to end the run
      // (exit code 1, crashed notice handled by cli as before, run-forever mode included); below that this pass is
      // skipped like an idle one: wait one scheduling interval and retry, with no idlePolls counting and no touching
      // everStarted (#293 part 2). One failed pass takes at most ~21 minutes of retries plus the fetch layer at the top
      // of schedule, so 3 passes take over an hour.
      const step = scheduleFailStep(scheduleFailures);
      if (step.stop) throw e;
      scheduleFailures = step.next;
      // 连续第 SCHEDULE_FAIL_MAX - 1 轮时先叫人来看（#397，alerts.ts）：下一轮再失败就结束运行、发 crashed；
      // 不带 issue（不属于某个议题）。
      // At SCHEDULE_FAIL_MAX - 1 passes in a row the human gets a heads-up first (#397, alerts.ts): one more failed
      // pass ends the run and sends crashed; no issue (no single ticket).
      if (scheduleFailAlert(step.next, SCHEDULE_FAIL_MAX))
        void notifier({ event: "scheduleFailing", reason: M.notifyScheduleFailing(step.next, SCHEDULE_FAIL_MAX) });
      console.warn(
        t(
          `  ⚠ 调度轮撞上临时错误，重试用完，本轮跳过（连续 ${step.next}/${SCHEDULE_FAIL_MAX}）`,
          `  ⚠ The scheduling pass hit a transient error and its retries ran out; skipping this pass (${step.next}/${SCHEDULE_FAIL_MAX} in a row)`,
        ),
      );
      await waitForSlotOrPoll(POLL_INTERVAL_MS);
      continue;
    }
    // 任一轮成功计数清零（#293 之二）；限流计数一并清零（#482）；同类临时错误计数也清零（#1015 的 decided 评论：
    // 「中间成功一次计数就清零」）。transientAlert 的 kind 传 null 表示成功。
    // Any successful pass resets the count (#293 part 2); the rate-limit count resets with it (#482), and so does the
    // same-class transient count (#1015's decided comment: one success in between clears it). transientAlert's null
    // kind stands for success.
    scheduleFailures = 0;
    scheduleQuotaFailures = 0;
    transientState = transientAlert(transientState, null).state;
    writeMetricsPass(); // 每轮调度后写指标快照（#395） / a metrics snapshot after each scheduling pass (#395)
    // 控制器空转计数（#1015）：放在两个 continue 前面——r.split（拆出了子议题，下一轮马上 prep）和 stopClaiming
    // （停领）都会跳过后面的代码，计数不能被跳过；ready / started 都在这两个分支里有意义（split 轮 ready=0，本来
    // 就不算空转）。开工或 ready=0 清零，连续 IDLE_ALERT_N 轮没开工发一次 controllerIdle。
    // The controller-idle count (#1015): before both continues — r.split (children split, prepped next pass right
    // away) and stopClaiming both skip the code below, and the count must not be skipped; ready / started mean
    // something in both branches (a split pass has ready=0, never idle anyway). Starting work or ready=0 clears;
    // IDLE_ALERT_N passes in a row without a start sends controllerIdle once.
    const idle = idleAlert(idleCount, r.ready, r.started);
    idleCount = idle.count;
    if (idle.fire) void notifier({ event: "controllerIdle", reason: M.notifyControllerIdle(r.ready, IDLE_ALERT_N) });
    if (r.split) continue;
    // 停领常在 schedule() 中途置位（prep 会话被 await 好几分钟）：本轮跳过空转 / 退出判定，回开头由停领分支等空再 drained()（#875）。
    // stopClaiming is often set mid-schedule() (a prep session is awaited for minutes): skip this pass's idle / exit checks
    // and go back to the top, where the stop branch waits for empty and then calls drained() (#875).
    if (stopClaiming) continue;
    if (running.size > 0 || r.started > 0) {
      idlePolls = 0;
      everStarted = true;
    } else if (r.prepLimitedUntil !== undefined) {
      // 没议题在做、prep 在等限额：等到重置再来，不算空转。recheck 每轮（≤60 秒）重读 limits.json（#634）：
      // CLI 清掉记录后不用重启就续跑。reloadModels 在主循环开头调过，phaseLimitedUntil 拿得到配置。
      // Nothing running and prep is waiting on a limit: wait for the reset, not counted as idle. The recheck rereads
      // limits.json every round (≤60 s, #634): after the CLI clears the record it resumes without a restart.
      // reloadModels ran at the top of the main loop, so phaseLimitedUntil has its config.
      const until = new Date(r.prepLimitedUntil).toLocaleString();
      console.log(t(`没有议题在做，等 prep 的用量限额到 ${until} 重置`, `Nothing running; waiting for prep's usage limit to reset at ${until}`));
      // 停领中提前醒来（#875、#891）：限额定时器和 drain 等待都要等，先看 drain——它更急着退出。drainWake.signal
      // 让停领那一刻立即返回，不等满一个 60 秒步；recheck 照旧每步醒来重读 limits.json（#634）。
      // Wake early while draining (#875, #891): both the limit timer and the drain wait are waits; drain is checked
      // first — it's the more urgent exit. drainWake.signal returns the moment the drain starts instead of sitting
      // out a 60 s step; recheck keeps rereading limits.json on every step wake (#634).
      await sleepUntil(r.prepLimitedUntil, () => (stopClaiming ? Date.now() : phaseLimitedUntil("prep")), drainWake.signal);
      continue;
    } else if (onlyPaused) {
      // only.txt 写坏导致暂停领取（#874）：空范围不是做完，不计空转、不做指定议题退出判定，等人改好文件下一轮恢复；
      // 落到循环底部共用的轮询等待。
      // Pickup paused by a broken only.txt (#874): an empty scope isn't done — no idle counting and no named-ticket
      // exit decision; wait for the human to fix the file, resuming next pass; fall through to the shared poll wait.
    } else {
      // SANDCASTLE_ONLY（#388）：一轮开不了工不等于做完——等 CI、等 blocker、等 main 修好的议题还会自己往下走，
      // 只有指定议题全部进入需要人处理的状态才立即结束（等人合并的写明 PR 号）；否则照常按 maxIdlePolls 空转计数。
      // SANDCASTLE_ONLY (#388): one idle pass doesn't mean done — tickets waiting for CI, a blocker or main to be
      // fixed can still progress on their own; the run ends at once only when every named ticket is in a human's
      // hands (awaiting merge naming its PR); otherwise idle polls keep counting per maxIdlePolls.
      const onlyExit = onlyMode ? onlyStop(onlyStates()) : undefined;
      if (onlyExit !== undefined) {
        console.log(onlyExit);
        endedBy = "only";
        break;
      }
      idlePolls++;
      if (idleStop(idlePolls, MAX_ITERATIONS)) {
        console.log(
          t(
            `没有可以开工的议题（都在等 blocker、等人审 PR，或需要人处理），连续空转 ${idlePolls} 次，结束运行。`,
            `No tickets can start (all waiting on blockers, PR reviews, or a human); ${idlePolls} idle polls in a row, stopping.`,
          ),
        );
        break;
      }
      // 分钟数用本轮实际间隔（#870）：低额度加倍时文案和实际等待一致。 / The minute count uses this pass's actual
      // interval (#870): the text matches the real wait when quota is low and the interval doubled.
      const mins = pollIntervalMs() / 60_000;
      const progress = idleProgress(idlePolls, MAX_ITERATIONS);
      console.log(
        t(
          `没有可以开工的议题（都在等 blocker、等人审 PR，或需要人处理），${mins} 分钟后再查（${progress}）。`,
          `No tickets can start (all waiting on blockers, PR reviews, or a human); checking again in ${mins} min (${progress}).`,
        ),
      );
    }
  } else {
    // 空位全满、这轮不调度（#395）：指标照写——running 会变（沙箱里的议题自己在走），队列沿用上一轮的 lastQueued。
    // Every slot taken, no scheduling this pass (#395): metrics are still written — running changes (sandboxed tickets
    // progress on their own) — with the previous pass's lastQueued as the queue.
    writeMetricsPass();
  }
  // 低额度期间轮询间隔加倍（#870）：间隔取本轮 writeMetricsPass 判定的状态，恢复后回原值。预检失败（6575）和
  // 临时错误（6664）两处等待不改——那些路径本轮不刷新额度，沿用上一轮的状态。
  // The poll interval doubles while quota is low (#870): the interval reads the state writeMetricsPass judged this
  // pass, back to the original once recovered. The waits at preflight-failure (6575) and transient-error (6664) stay
  // untouched — those paths don't refresh the quota this pass and keep last pass's state.
  await waitForSlotOrPoll(pollIntervalMs());
}

// 最后合并的议题在上次 fetch 之后才进远端，收尾再同步一次（#844 后收尾不再碰宿主机工作区：没有基线门要评）。
// The last merged tickets reached the remote after the previous fetch, so sync once more at the end (after #844 the
// wrap-up no longer touches the host's working tree: there is no baseline gate left to judge).
await gitRemoteOrThrow(["fetch", REMOTE, BASE_BRANCH]);
// 还有没有带 pr-open 的 open 议题；查不到时当作有，照旧提醒去审。 / Whether any open ticket still has pr-open; if the query fails assume yes and keep the review reminder.
function prOpenLeft(): boolean {
  const r = attempt(() => listIssues([LABEL.prOpen]));
  return !r.ok || r.value.length > 0;
}
// 结尾文案：范围内还有因 prep 出错被跳过的议题时不打「全部完成」（#471，S2 压测 30 个只合并 6 个），列出议题号、
// 写明下次运行会重试；一个议题都没开工的空转退出照旧说明原因，其余才说「全部完成」。
// Ending text: while in-scope tickets skipped by prep errors remain, never claim "All done" (#471, the S2 load run
// merged only 6 of 30) — list the numbers and note the next run retries; an idle exit that never started a ticket keeps
// explaining why; everything else still says "All done".
const prepSkipped = [...prepErrored].sort((a, b) => a - b);
if (prepSkipped.length > 0) console.log(`\n${prepErrorSummary(prepSkipped)}`);
else if (everStarted)
  console.log(
    t(
      `\n全部完成。${BASE_REF} 已是最新（宿主机工作区未被改动）` +
        (prOpenLeft() ? `；带 ${LABEL.prOpen} 的议题在 ${forge.name} 上等你审。` : "。"),
      `\nAll done. ${BASE_REF} is up to date (the host's working tree was left untouched)` +
        (prOpenLeft() ? `; tickets labelled ${LABEL.prOpen} are waiting for your review on ${forge.name}.` : "."),
    ),
  );
else console.log(`\n${idleSummary(waitingOn, LABEL)}`);
// 正常结束也发一条 exited（#398）：capWait 封顶 10 秒——notifier 重试最坏约 25 秒，不能拖住退出；
// 原因按结束方式写明（全部完成 / 连续空转 / 指定的议题都已交给人）。baseline 分支（SANDCASTLE_BASELINE）
// 不是运行循环，不发。
// The normal end also sends one exited (#398): capped at 10 s by capWait — a notifier retry can take ~25 s at
// worst and must not hold the exit; the reason names how the run ended (all done / idle cap / named tickets with
// a human). The baseline branch (SANDCASTLE_BASELINE) isn't the run loop and sends nothing.
// prep 出错被跳过的议题还剩着时按「空转」报（#471）：说 done 会让用户以为都做完了。 / With skipped prep tickets remaining the reason is "idle" (#471): "done" would read as everything finished.
await capWait(notifier({ event: "exited", reason: M.notifyExitedEnd(endedBy ?? (everStarted && prepErrored.size === 0 ? "done" : "idle")) }), 10_000);
}

// 运行结束：事件循环空了就照常退出；依赖里漏掉的定时器还挂着时，过一会儿按退出码强制退出（原因见 lifecycle.ts 的 exitWhenDone）。
// Run finished: exit normally once the event loop is empty; if a timer leaked by the dependency is still pending, force the exit with the exit code shortly after (see exitWhenDone in lifecycle.ts).
exitWhenDone();
