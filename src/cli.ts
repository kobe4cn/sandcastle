#!/usr/bin/env node
// sandpipe 的命令行入口（在目标项目根目录运行）。用法见 help()。终端语言先按环境（SANDPIPE_LANG / LANG），读到项目配置后跟项目。
// sandpipe CLI entry (run in the target project's root). Usage is in help(). Terminal language starts from the environment (SANDPIPE_LANG / LANG) and follows the project once its config is loaded.
import { t, termLanguage } from "./term.ts";
import { scopeArg } from "./scope.ts";
import { validateArgs } from "./cli-args.ts";
import type { NotifyTarget } from "./notify-targets.ts";

const help = () =>
  t(
    `用法（在目标项目根目录运行）：
  sandpipe [run]       跑流水线；SANDCASTLE_ONLY=12,13 只做这几个议题（也可在 .sandcastle/only.txt 写议题号：每轮重读、
                      改完下一轮生效不用重启，文件优先于环境变量，逗号或换行分隔，# 开头的行是注释，空文件不限范围）
                      [--scope label:<标签名>|assignee:<登录名>] 多人分议题：只处理范围内（且带 Sandcastle 标签）的议题；
                      可写 label:<标签名> 或 assignee:<登录名>（推荐 assignee:@me，本机 gh / glab 登录账号），多个用逗号分开表示「且」（例 assignee:@me,label:x）；
                      assignee: 范围也接没指派人的议题（先认领先做），已指派给别人的不碰；也可以在 .sandcastle/.env 里写 SANDCASTLE_SCOPE（不提交、每人一份），命令行优先
  sandpipe onboard     接入新项目：生成 .sandcastle/ 配置与 PROJECT.md，装上下文预算 hook
                      [--no-agent] 不让 agent 补全 PROJECT.md；[--model <名>] agent 用的模型，默认 opus
                      [--lang zh|en] PROJECT.md 草稿和 issue / PR / 终端用的语言，默认按提交信息判断（提交少于 5 条时按项目文档）
                      [--questions-only] 只生成缺口清单 .sandcastle/OPEN-QUESTIONS.md（给早于清单接入的项目），不动其他文件；也认 --verbose
                      [--verbose] 打出探测、文件、校验的完整明细和 agent 的 stderr 与笔记全文（默认每个阶段只给一到两行摘要）
  sandpipe doctor      跑之前的检查：配置、PROJECT.md、项目知识、models.json、.env、平台登录、标签、镜像、hook
                      [--fix] 缺的标签和镜像直接建上
                      [--notify-test] 发一条测试通知
  sandpipe status      只读汇总（本地视角，不连平台）：控制进程租约（本机还是其他机器）+ 全局视图（在跑 / 排队的议题、
                      最近 24 小时合并 / stuck / 失败分布、平均耗时、当天 token）+ 每个议题当前的交付 / 尝试 / 阶段 / 结果
                      [--json] 上面的信息改输出一份 JSON（指标 + 租约 + 快照时刻），给脚本消费
  sandpipe runs        只读列出交付和各次尝试（含已结束的），带最后一条失败事件的类别
  sandpipe inspect <交付 ID>  只读看一个交付的各次尝试、环境、失败事件、产物清单校验和下一步可执行的操作（找不到时退出码 1）
  sandpipe cancel <交付 ID>  取消这个交付正在跑的尝试（幂等、保留证据）：写一个取消请求文件交控制进程中止；
                      已结束 / 已取消 / 没有在跑的只提示（退出码 0），交付不存在退出码 1
  sandpipe retry <交付 ID>  同一交付再开一次新尝试（旧尝试的记录保留）：写一个 retry 请求文件，由控制进程（正在
                      跑的，或下一次 run）消费后从头重跑；正在跑的先 cancel（退出码 1），重复请求只提示（退出码 0）
  sandpipe resume <交付 ID>  恢复这个交付（尝试号不变，按现有恢复路径继续）：先验证本地状态——是这个议题的当前
                      交付、没结束、在允许恢复的检查点、没在跑——通过才写 resume 请求文件；验证不过退出码 1
  sandpipe report [<议题号>]  生成本地 HTML 报告到 .sandcastle/logs/reports/：各次交付与尝试、失败事件、截图与
                      RESULT.md、日志链接（不传议题号写 all.html，找不到数据只提示）
  sandpipe usage [<议题号>]  只读列出 token 用量（.sandcastle/logs/usage.jsonl）：按议题、按本地日期、按阶段
                      （prep / implement / review / revise / fix / rebase / re-review），配了花费上限时合计行给占比；
                      warmup 是第一次动手（Edit / Write / MultiEdit，或判定为写文件的 Bash）前那条 assistant 消息
                      的上下文大小，Bash 判不准时偏向不算；写到临时目录（/tmp、$TMPDIR、/var/tmp、/dev）的日志不算动手
  sandpipe limits [clear [<档案>]]  查看 / 清除用量限额记录（.sandcastle/logs/limits.json）：列出每个档案的恢复时间
                      （和记录时间）；clear <档案> 清一条、clear 清全部，正在等限额的控制进程一分钟内续跑、不用重启
  sandpipe gc [--dry-run]  清理本工具拥有的过期本地资源：容器、服务容器、产物、日志、交付历史、请求文件（不连平台；
                      --dry-run 只列候选，不删任何东西）
  sandpipe preview <议题号> [--ttl <分钟>] [--close]  打开这个议题正在跑的沙箱里的应用（本机 127.0.0.1、token 鉴权、
                      到期自动失效，沙箱关闭时一起关；--close 提前撤销；要配 preview）
  sandpipe ui [--port <端口>]  本机控制台（ADR 0018）：起一个只监听 127.0.0.1 的网页，浏览器打开打印出来的链接
                      （带 token，换成 cookie 后一直有效到 Ctrl-C），看控制进程在线 / 离线 / 在其他机器，
                      SSE 每 2 秒刷新；页面上的文本都过脱敏
  sandpipe projects add <路径> [--name <显示名>] | remove <路径> | list  维护本机项目登记文件（~/.config/sandpipe/projects.json，设了 XDG_CONFIG_HOME
                      就在那下面；工厂总览的数据源）：add 把相对路径转成绝对路径后登记，要求目录存在且是 sandpipe 项目
                      （有 .sandcastle/sandcastle.config.ts），重复登记报错；remove 按绝对路径移除；list 列出显示名与路径，
                      目录已不存在的标出；登记文件损坏或结构不对时报错退出码 1，不覆盖原文件
  sandpipe baseline    在沙箱里对 origin/main 跑一次完整门槛，只报告不新建议题（接入新项目时，见 docs/onboarding-checklist.zh-CN.md）
  sandpipe promote <分支>  为集成分支对 baseBranch 开 PR（只开不合并，交给人审核）：正文列出分支上合入的议题和相对
                      baseBranch 的提交数；同一分支已有 open PR 时只更新正文；分支不存在、相对 baseBranch 没有新
                      提交、分支就是 baseBranch 时报错
  sandpipe todo [--scope label:<标签名>|assignee:<登录名>]  只读列出等人处理的事：stuck、pr-open（带 PR 链接）、
                      needs-triage、main-broken 的议题，每项带链接、要做的动作和等了多久，超过 24 小时的排前标出；
                      套用范围（main-broken 这类仓库级议题不受限），没设范围就显示全部
  sandpipe notify --test  对配置的每个通知目标各发一条测试消息，逐个目标报成功或失败（URL 和密钥只查有没有值，不回显）
  sandpipe runner setup [--yes] [--reregister]  只对 GitLab 项目：围绕 Podman 起常驻 gitlab-runner 容器、用 glab 建项目级 Runner 并
                      非交互注册（docker executor 指向 Podman socket），建完 verify 并确认 Runner 在线；已装且在线时
                      只报状态（幂等）。--yes 跳过执行前确认；非交互终端没给 --yes 时拒绝执行；--reregister 清掉
                      GitLab 上已失效的旧注册重新建。注意：容器挂载 Podman socket，等同于把该用户 Podman 的全部权限给了它
  sandpipe update      把项目 .claude/ 里本工具的 hook、子代理、skill 刷成当前版本（内容和模板不同的会询问），重写 .sandcastle/tsconfig.json（升级后跑）
  sandpipe skill       把 prep-ticket skill 装到 ~/.claude/skills/，任何仓库都能用 /prep-ticket（装过的话 update 会顺带刷新）
  sandpipe upgrade     装 npm 上的最新版本（按安装方式用 npm 或 pnpm）
  sandpipe --version
  sandpipe --help

终端语言：项目配置的 language；没有项目配置时看 LANG。设 SANDPIPE_LANG=zh|en 可以强制指定。`,
    `Usage (run in the target project's root):
  sandpipe [run]       run the pipeline; SANDCASTLE_ONLY=12,13 only works these tickets (or list them in
                      .sandcastle/only.txt: re-read every pass, a change applies the next pass without a restart; the
                      file wins over the variable, comma or newline separated, lines starting with # are comments, an
                      empty file means no scope limit)
                      [--scope label:<name>|assignee:<login>] multi-person scoping: handle only in-scope tickets (that
                      also carry the Sandcastle label); write label:<name> or assignee:<login> (assignee:@me, this machine's
                      gh / glab login, recommended), comma-separating several to AND them (e.g.
                      assignee:@me,label:x); an assignee: scope takes unassigned tickets too (first claim wins) and
                      leaves tickets assigned to someone else alone; SANDCASTLE_SCOPE in .sandcastle/.env works too
                      (uncommitted, one per person), the command line winning
  sandpipe onboard     onboard a new project: generate the .sandcastle/ config and PROJECT.md, install the context budget hook
                      [--no-agent] don't let the agent complete PROJECT.md; [--model <name>] model for the agent, default opus
                      [--lang zh|en] language of the PROJECT.md draft and of issues / PRs / the terminal, default from the commit messages (from the project docs with fewer than 5 commits)
                      [--questions-only] only write the open questions list .sandcastle/OPEN-QUESTIONS.md (for projects onboarded before it existed), touching nothing else; also honors --verbose
                      [--verbose] print the full detection, file and validation details plus the agent's stderr and notes (one to two summary lines per stage by default)
  sandpipe doctor      pre-run checks: config, PROJECT.md, project knowledge, models.json, .env, forge login, labels, image, hook
                      [--fix] create missing labels and the image
                      [--notify-test] send a test notification
  sandpipe status      read-only summary (local view, no forge): the control-process lease (this or another machine) plus
                      a global view (running / queued tickets, the last 24 hours' merges / stuck / failure distribution,
                      average duration, today's tokens) plus each ticket's current delivery / attempt / phase / result
                      [--json] print it all as one JSON object (metrics + lease + snapshot moment) for scripts
  sandpipe runs        read-only list of deliveries and their attempts (finished ones included), with the last failure event's class
  sandpipe inspect <delivery id>  read-only view of one delivery's attempts, environment, failure events, manifest checks and allowed next actions (exit code 1 when not found)
  sandpipe cancel <delivery id>  cancel this delivery's running attempt (idempotent, evidence kept): writes one
                      cancel-request file for the control process to abort; already ended / cancelled or nothing
                      running only notes (exit 0), an unknown delivery exits 1
  sandpipe retry <delivery id>  open a new attempt of the same delivery (the old attempt's records stay): writes one
                      retry-request file consumed by the control process (the running one, or the next run) and reruns
                      from the start; a running delivery asks to cancel first (exit 1), a repeat request only notes (exit 0)
  sandpipe resume <delivery id>  resume this delivery (attempt number unchanged, on the existing resume path):
                      validates the local state first — it is this ticket's current delivery, not ended, at an allowed
                      checkpoint, not running — and only then writes the resume-request file; a failed check exits 1
  sandpipe report [<issue>]  generate a local HTML report under .sandcastle/logs/reports/: every delivery and
                      attempt, the failure events, screenshots and RESULT.md, log links (writes all.html
                      without an issue; only a note when there is no data)
  sandpipe usage [<issue>]  read-only token usage listing from .sandcastle/logs/usage.jsonl: by ticket, by local
                      date and by phase (prep / implement / review / revise / fix / rebase / re-review), total
                      rows carrying the cap share when spend limits are set; warmup is the context of the assistant
                      message right before the first act of editing (Edit / Write / MultiEdit, or a Bash judged to
                      write files), with unsure Bash calls counted as not editing, and logs redirected into temp
                      dirs (/tmp, $TMPDIR, /var/tmp, /dev) not counting as editing
  sandpipe limits [clear [<profile>]]  view / clear usage-limit records (.sandcastle/logs/limits.json): lists each
                      profile's reset time (and when it was recorded); clear <profile> removes one, clear removes all;
                      a control process waiting on a limit resumes within a minute, no restart needed
  sandpipe gc [--dry-run]  reclaim this tool's stale local resources: containers, service containers, artifacts, logs,
                      delivery history, request files (no forge); --dry-run only lists candidates, removing nothing
  sandpipe preview <issue> [--ttl <minutes>] [--close]  open the app in the ticket's live sandbox (host 127.0.0.1 only,
                      token auth, expires on its own, closed with the sandbox; --close revokes early; needs preview)
  sandpipe ui [--port <port>]  the local console (ADR 0018): starts a web page bound to 127.0.0.1 only; open the
                      printed link (carries the token, swapped for a cookie that lasts until Ctrl-C) to watch the
                      control process's online / offline / on-another-machine state, refreshed by SSE every 2
                      seconds; everything shown on the page goes through redaction
  sandpipe projects add <path> [--name <display name>] | remove <path> | list  maintain the local project registry (~/.config/sandpipe/projects.json, or under
                      XDG_CONFIG_HOME when set; the factory overview's data source): add resolves relative paths to absolute ones before
                      registering and requires an existing sandpipe project (the directory has .sandcastle/sandcastle.config.ts), erroring on a
                      duplicate; remove drops it by absolute path; list shows display names and paths, flagging directories that no longer
                      exist; a corrupt or malformed registry errors out with exit code 1 and is never overwritten
  sandpipe baseline    run the full gate once against origin/main in a sandbox, report only (when onboarding, see docs/onboarding-checklist.md)
  sandpipe promote <branch>  open a PR from an integration branch to baseBranch (opened only, never merged; for a human
                      to review): the body lists the tickets merged into the branch and the commits ahead of baseBranch;
                      an existing open PR on the same branch gets its body updated only; a missing branch, no commits
                      past baseBranch, or the branch being baseBranch itself errors out
  sandpipe todo [--scope label:<name>|assignee:<login>]  read-only list of what's waiting on a human: stuck, pr-open
                      (with the PR link), needs-triage and main-broken tickets, each with a link, the action to take
                      and how long it has waited; anything past 24 hours sorts first and gets flagged; the scope
                      applies (repo-wide tickets like main-broken escape it), and with no scope set everything shows
  sandpipe notify --test  send one test notification to each configured target, reporting per target (URL and secret are only checked for presence, never echoed)
  sandpipe runner setup [--yes] [--reregister]  GitLab projects only: start a persistent gitlab-runner container around Podman, create a project-level runner with glab
                      and register it non-interactively (docker executor pointed at the Podman socket), then verify and confirm the runner is
                      online; an installed online runner only reports status (idempotent). --yes skips the pre-run confirmation; a non-interactive
                      terminal refuses unless --yes is given; --reregister wipes a registration that has gone stale on GitLab's side and starts over.
                      Note: the container mounts the Podman socket, which hands it that user's full Podman authority
  sandpipe update      refresh this tool's hook, subagent and skill under .claude/ (asks about files that differ from the template) and rewrite .sandcastle/tsconfig.json (run after upgrading)
  sandpipe skill       install the prep-ticket skill into ~/.claude/skills/ so /prep-ticket works in any repo (update refreshes it once installed)
  sandpipe upgrade     install the latest version from npm (with npm or pnpm, matching how it was installed)
  sandpipe --version
  sandpipe --help

Terminal language: the project config's language; without a project config, LANG. Set SANDPIPE_LANG=zh|en to force one.`,
  );

const [cmd = "run", ...rest] = process.argv.slice(2);

// 子命令后面带 --help 也只打印帮助：onboard / run 这类命令一跑就会改文件、调 agent。
// A subcommand followed by --help only prints help too: commands like onboard or run change files and call the agent as soon as they start.
if (rest.includes("--help") || rest.includes("-h")) {
  console.log(help());
  process.exit(0);
}

// 分派前的统一参数校验（#1259）：未知参数 / 缺值打印中英文报错加该子命令的用法行、退出码 2，不执行任何动作
// （不加载配置、不改文件、不调 agent）。规格与判定在 cli-args.ts 的纯函数里。
// Unified argument validation before dispatch (#1259): unknown flags / missing values print a zh/en error with the
// subcommand's usage line and exit 2, running nothing (no config load, no file writes, no agent call). The spec and
// the decision live in cli-args.ts as pure functions.
const checked = validateArgs(cmd, rest);
if (!checked.ok) {
  console.error(checked.message);
  process.exit(2);
}

// 没接住的错误（多半是在项目外运行、配置写错）只打消息，不打压缩后的源码行和堆栈；SANDPIPE_DEBUG=1 时打完整堆栈。
// Uncaught errors (usually running outside a project or a broken config) print only the message, not the minified source line and stack; SANDPIPE_DEBUG=1 prints the full stack.
try {
  // run 的 --scope（#370、ADR 0014）：写进进程环境变量再加载 main.ts——main 里它排在 .sandcastle/.env 的
  // SANDCASTLE_SCOPE 前面，所以命令行优先。
  // run's --scope (#370, ADR 0014): written into the process env before main.ts loads — main ranks it ahead of
  // .sandcastle/.env's SANDCASTLE_SCOPE, so the command line wins.
  if (cmd === "run") {
    const scope = scopeArg(rest);
    if (scope !== undefined) process.env.SANDCASTLE_SCOPE = scope;
    await import("./main.ts");
  }
  else if (cmd === "baseline") {
    process.env.SANDCASTLE_BASELINE = "1";
    await import("./main.ts");
  } else if (cmd === "onboard") await (await import("./onboard.ts")).onboard(rest);
  else if (cmd === "doctor") await (await import("./doctor.ts")).doctor(rest);
  // 只读运维命令（S10b #279 的 status / runs / inspect、S11b #287 的 report）：动态 import，不加载 main.ts（有顶层副作用）。它们也不连 forge；项目配置只有 inspect / report 读——尽力读 artifacts.s3 补下载产物，读不到就跳过（inspect #328、report #338）。
  // cancel（S10c #280）同路动态 import，也不连 forge、不读项目配置，但写一个取消请求文件（.sandcastle/logs/requests/），由控制进程的扫描定时器消费。
  // retry / resume（S10d #281）也同路：同样只写一个请求文件（retry- / resume-<交付 ID>），由控制进程（正在跑的，或下一次 run）在 plan 之前消费。
  // gc（S10e #282）也同路：本地清理（要 await，它是 async），连不连平台无关、只删本地文件和容器（含 S07d 的遗留服务容器）；读不到项目配置时跳过容器和服务容器这两类。
  // The read-only ops commands (status / runs / inspect from S10b #279, report from S11b #287): dynamically imported, never loading main.ts (top-level side effects). They contact no forge; only inspect / report read the project config — a best-effort artifacts.s3 read to backfill artifacts, skipped when unreadable (inspect #328, report #338).
  // cancel (S10c #280) is dynamically imported the same way, contacts no forge and reads no project config either, but writes one cancel-request file (.sandcastle/logs/requests/) for the control process's scan timer to consume.
  // retry / resume (S10d #281) take the same path: they too only write one request file (retry- / resume-<delivery id>), consumed by the control process (the running one, or the next run) before plan.
  // gc (S10e #282) takes the same path: a local cleanup (awaited — it's async), forge-irrelevant, removing only local files and containers (S07d's stale service containers included); it skips the container and service-container kinds when the project config can't be read.
  else if (cmd === "status") (await import("./ops.ts")).status(rest);
  else if (cmd === "runs") (await import("./ops.ts")).runs(rest);
  else if (cmd === "inspect") await (await import("./ops.ts")).inspect(rest);
  else if (cmd === "cancel") (await import("./ops.ts")).cancel(rest);
  else if (cmd === "retry") (await import("./ops.ts")).retry(rest);
  else if (cmd === "resume") (await import("./ops.ts")).resume(rest);
  else if (cmd === "report") await (await import("./report.ts")).report(rest);
  // usage（#373 子议题 2，#390）同路只读：只读 usage.jsonl 按议题 / 按天 / 按阶段汇总 token，不连 forge、不写任何文件；
  // 项目配置的 spendLimit 尽力读来算合计行的占比，读不到当没配。
  // usage (sub-ticket 2 of #373, #390) takes the same read-only path: usage.jsonl only, folded into per-ticket /
  // per-day / per-phase token totals, no forge, nothing written; the config's spendLimit is read best-effort for
  // the total rows' shares, unreadable counting as unset.
  else if (cmd === "usage") await (await import("./usage-report.ts")).usage(rest);
  // limits（#634）同路：查看 / 手动清除 limits.json 的限额记录，不连 forge、不加载 main.ts；等限额的控制进程
  // 每轮重读这个文件，clear 之后不用重启就续跑。
  // limits (#634) takes the same path: view / manually clear limits.json's limit records, no forge, no main.ts;
  // a control process waiting on a limit rereads that file every round, so after a clear it resumes without a restart.
  else if (cmd === "limits") (await import("./limits-cmd.ts")).limits(rest);
  // projects（#1318，工厂总览一）：本机项目登记文件（~/.config/sandpipe/projects.json）的增删查，不连 forge、
  // 不加载 main.ts；登记文件是工厂总览的数据源，数据层（#1321）与页面入口（#1322）复用 projects.ts 的导出。
  // projects (#1318, factory overview 1): add / remove / list over the local project registry
  // (~/.config/sandpipe/projects.json), no forge and no main.ts; the registry feeds the factory overview, whose data
  // layer (#1321) and page entry (#1322) reuse projects.ts's exports.
  else if (cmd === "projects") await (await import("./projects.ts")).projects(rest);
  else if (cmd === "gc") await (await import("./gc.ts")).gc(rest);
  // preview（S11d #285）：动态 import，不加载 main.ts；读项目配置的 preview、起预览网关容器，不连 forge。
  // preview (S11d #285): dynamically imported, never loading main.ts; reads the project's preview config and starts a preview gateway container, contacting no forge.
  else if (cmd === "preview") await (await import("./sandbox/preview.ts")).preview(rest);
  // ui（#682、ADR 0018）：本机控制台，动态 import——console/ 只读本地文件、不加载 main.ts；待办面板（#686）
  // 在控制台进程里每 2 分钟连一次 forge、缓存结果。
  // ui (#682, ADR 0018): the local console, dynamically imported — console/ only reads local files, never loading
  // main.ts; the to-do panel (#686) contacts the forge once every 2 minutes in the console process and caches the result.
  else if (cmd === "ui") await (await import("./console/server.ts")).ui(rest);
  // promote（#586、ADR 0016）：为集成分支对 baseBranch 开 PR（只开不合），动态 import——promote.ts 只读配置，不加载 main.ts。
  // promote (#586, ADR 0016): opens a PR from an integration branch to baseBranch (opened only, never merged), dynamically imported — promote.ts reads only the config and never loads main.ts.
  else if (cmd === "promote") await (await import("./promote.ts")).promote(rest);
  // todo（#673、父议题 #667 的通知系列）：只读列出等人处理的待办清单（stuck / pr-open / needs-triage / main-broken），
  // 动态 import——todo.ts 只读配置和平台列表，不加载 main.ts。
  // todo (#673, the notification series of parent #667): read-only to-do list of what's waiting on a human (stuck /
  // pr-open / needs-triage / main-broken), dynamically imported — todo.ts reads only the config and platform listings,
  // never loading main.ts.
  else if (cmd === "todo") await (await import("./todo.ts")).todo(rest);
  // notify --test（#1044）：对配置的每个通知目标各发一条测试消息，动态 import——notify-cmd.ts 只读配置和 .env，不加载 main.ts。
  // notify --test (#1044): sends one test notification per configured target, dynamically imported — notify-cmd.ts reads
  // only the config and .env, never loading main.ts.
  else if (cmd === "notify") await (await import("./notify-cmd.ts")).notify(rest);
  // runner setup（#1098，#995 拆出）：GitLab 项目围绕 Podman 起 gitlab-runner 容器并注册项目级 Runner；动态
  // import——runner-setup.ts 只读项目配置和宿主机命令，不加载 main.ts、不连 GitHub 的 forge。
  // runner setup (#1098, split from #995): starts a gitlab-runner container around Podman and registers a
  // project-level runner for GitLab projects; dynamically imported — runner-setup.ts only reads the project config
  // and the host's commands, never loading main.ts nor contacting the GitHub forge.
  else if (cmd === "runner") await (await import("./runner-setup.ts")).runner(rest);
  else if (cmd === "update") {
    const { updateClaudeFiles, hasGlobalSkill, installGlobalSkill } = await import("./onboard.ts");
    // 全局 skill 盖过项目里的同名 skill，装过就一起刷新，免得项目里用到旧版
    // The global skill shadows the project's copy, so refresh it too once installed, or projects would use an old version
    const changed = [...(await updateClaudeFiles(process.cwd())), ...(hasGlobalSkill() ? installGlobalSkill() : [])];
    console.log(changed.length ? changed.map((f) => `✓ ${f}`).join("\n") : t("没有文件被改动。", "No files changed."));
  } else if (cmd === "skill") {
    const changed = (await import("./onboard.ts")).installGlobalSkill();
    console.log(changed.length ? changed.map((f) => `✓ ${f}`).join("\n") : t("全局 skill 已是当前版本。", "The global skill is already current."));
    console.log(t("新开一个 Claude Code 会话就能用 /prep-ticket。", "Start a new Claude Code session to use /prep-ticket."));
  } else if (cmd === "upgrade") {
    const command = (await import("./version.ts")).upgradeCommand();
    const { execSync } = await import("node:child_process");
    console.log(command);
    execSync(command, { stdio: "inherit" });
    console.log(t("装好了。到各项目里跑 sandpipe update 刷新 .claude/ 下的文件和 .sandcastle/tsconfig.json。", "Installed. Run sandpipe update in each project to refresh the files under .claude/ and .sandcastle/tsconfig.json."));
  } else if (cmd === "--help" || cmd === "-h" || cmd === "help") console.log(help());
  else if (cmd === "--version" || cmd === "-v") console.log((await import("./version.ts")).VERSION);
  else {
    console.error(`${t("不认识的命令：", "Unknown command: ")}${cmd}\n\n${help()}`);
    process.exit(1);
  }
} catch (e) {
  console.error(process.env.SANDPIPE_DEBUG ? e : `✗ ${e instanceof Error ? e.message : String(e)}`);
  if (!process.env.SANDPIPE_DEBUG) console.error(t("（设 SANDPIPE_DEBUG=1 看完整堆栈）", "(set SANDPIPE_DEBUG=1 for the full stack)"));
  // run 异常退出前发一条 crashed 通知（原因只取错误第一行；notify.ts 自带 10 秒上限、从不 reject，发不出去照常退出码 1）。
  // 这条不重试（retry: false），总等待不因为重试变长、仍封顶 10 秒；目标按多目标推送认（#1043）：项目配置读得到就
  // 逐目标发（各带自己的 format 和 env / secretEnv 变量），读不到退回默认变量名 SANDPIPE_NOTIFY_WEBHOOK 的单目标。
  // Send a crashed notification before an abnormal run exit (reason is the error's first line; notify.ts caps at 10 s
  // and never rejects; exit code stays 1 when it can't be sent). This one doesn't retry (retry: false), so the total
  // wait doesn't grow and still caps at 10 s. Targets follow multi-target push (#1043): with the project config
  // readable, one notification goes out per target (each with its own format and env / secretEnv variables); the single
  // default-key target SANDPIPE_NOTIFY_WEBHOOK is the fallback when it isn't.
  if (cmd === "run") {
    try {
      const { createNotifier, readNotifyUrl } = await import("./notify.ts");
      const { redactKnown, redactingNotifier } = await import("./redact.ts");
      const reason = (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
      // crashed 通知也过脱敏（#237）：cli 和 main 同进程、共用 redact.ts 的模块状态——main 已登记过值则生效；
      // 配置加载前就崩时 Set 为空，redactKnown 原样返回，不报错（cli 不额外读 .sandcastle/.env 补登记）。
      // The crashed notification passes redaction too (#237): the CLI shares the process and redact.ts's module state with main — values main registered take effect;
      // a crash before the config loaded finds an empty Set and redactKnown returns the text unchanged (the CLI doesn't read .sandcastle/.env to register more).
      // cli 平时不加载项目配置，异常出口这里尽力读一次（动态 import，理由同 ops.ts 的 loadProjectSoft：静态引入
      // 会拉进 forges / podman provider）；读不到退回默认单目标。没配 URL 的目标 createNotifier 返回 no-op、自动跳过。
      // The CLI normally loads no project config; this abnormal exit best-effort reads it once (dynamic import, same
      // reasoning as ops.ts's loadProjectSoft: a static import pulls forges / the podman provider in); the default
      // single target is the fallback when unreadable. A target with no URL gets a no-op notifier and is skipped.
      let targets: NotifyTarget[] | undefined;
      try {
        targets = (await (await import("./profile.ts")).loadProject()).notify.targets;
      } catch {
        // 配置缺失或校验不过：走默认单目标。 / Missing or invalid config: the default single target.
      }
      const notification = { event: "crashed" as const, reason };
      await Promise.allSettled(
        (targets ?? [{ env: "SANDPIPE_NOTIFY_WEBHOOK", format: "generic" as const }]).map((tg) =>
          redactingNotifier(
            createNotifier({
              url: readNotifyUrl(tg.env),
              secret: tg.secretEnv === undefined ? undefined : readNotifyUrl(tg.secretEnv),
              format: tg.format,
              language: termLanguage(),
              warn: console.warn,
              retry: false,
            }),
            redactKnown,
          )(notification),
        ),
      );
    } catch {
      // 通知本身出错不改变退出行为。 / A failure in the notification doesn't change how the process exits.
    }
  }
  process.exit(1);
}
