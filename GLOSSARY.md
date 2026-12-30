# Sandcastle

把 GitHub issue 变成 PR 并合并的无人值守流水线。这份术语表收录流水线和接入（onboard）过程中用到的项目自己的说法。

## Language

**项目知识**:
流水线里的 agent 了解一个项目的全部来源，即写下来的文档，按来源分为事实、规范、意图三类。它不等同于 PROJECT.md：PROJECT.md、术语表、ADR 都是它的载体。
_Avoid_: 项目文档、project notes

**事实**:
能从代码推出来的项目知识，比如目录结构、命令、测试框架、依赖的服务。
_Avoid_: 项目信息、基础信息

**规范**:
部分能从代码推出来的项目知识，比如代码风格、测试写法、提交约定；agent 可以起草，但要人确认。
_Avoid_: 风格指南、编码标准

**意图**:
推不出来、只能由人说出来的项目知识，比如业务规则、领域术语、红线、设计原因。
_Avoid_: 需求、背景知识

**缺口清单**:
onboard 时拿不准、需要人补的规范类和意图类问题，提交进仓库，换机器、换人后还在。每条的答案写进对应文档才算补完，人答「不需要」也算补完。
_Avoid_: 需要人确认、待补、TODO、开放问题、已知缺口

**议题**:
平台上的一条 issue，流水线认领和交付的基本单位：排期、实现、评审、合并都以一个议题为单位进行；由 prep 拆出的子议题继承它的标签和里程碑。
_Avoid_: 票、工单、任务

**运行版本**:
正在跑流水线的那份 sandpipe，即固定版本号的 npm 包（本仓库用 `pnpm dlx sandpipe@<版本>` 跑）。区别于仓库 main 上的代码：流水线合进 main 的改动，要等发版并升级之后才成为运行版本（ADR 0004）。
_Avoid_: 当前版本、线上版本

**自举**:
用运行版本的 sandpipe 处理 sandcastle 仓库自己的议题。
_Avoid_: dogfooding、自部署

**可信作者**:
流水线采纳其内容的 GitHub 账号：机器人账号、项目配置 `trustedAuthors` 里的登录名、或在仓库有 admin / write 权限的人。只有可信作者写的议题正文和评论才是 agent 的指令，其他人的只是参考材料。议题作者不可信时，流水线打 `needs-triage`（意思和人手动打的一样：等维护者看过）并跳过；有写权限的人看过后打 `sandcastle:trusted`、去掉 `needs-triage`，议题才会被处理（ADR 0006）。
_Avoid_: 白名单用户、协作者、有权限的人

**交付**:
一个议题从开工到合并或放弃的一次完整过程。控制进程中断后续跑，仍是同一次交付；人发起重做才是新的交付。
_Avoid_: run、执行、运行（代码里历史上的 `runId` 指议题号，不是交付）

**PR 验收**:
对一个不是 Sandcastle 实现的现成 PR 做的一次只读评估：不改分支上的代码，按验收依据逐条核对，结论是合并、打回或留给人。不算交付；要修的问题打回给 PR 作者。验收会话和最新 base 冲突时接一次冲突补救（#746）：agent 会话在 PR 分支上解冲突、复审，过了由宿主机普通 push；只在非自定义沙箱、非 isolated provider 时补救（自定义沙箱的挂载不由 `runPolicy.mounts` 决定），补救会话总按 minimal 挂载（#761，没配 minimal 的项目也能补救）；补救条件不满足或补救失败时不动结论，失败发脱敏评论请作者自己解决。
_Avoid_: 审核、review（review 指交付里的评审阶段）

**议题验证**:
交付里排在实现和评审之间的阶段（verify，ADR 0019）。它新开一个会话，只读议题和改动，负责浏览器验收、沉淀 e2e 用例、写验收说明。产品代码它不改，只有自己沉淀的 e2e 用例可以写可以改；发现问题就打回改代码，改完再验证一次。只有页面议题（议题里写了浏览器验收要求，或改动碰到了页面）才跑这一步，其余的议题由实现顺手写验收说明。
_Avoid_: 验收（单说容易和 PR 验收混淆）、测试阶段

**交接**:
一次实现会话没做完时，留给下一次实现会话的结构化进度评论（#770）：已改、各条验收标准的状态、下一步、坑，四节都齐才算数；只认可信作者发的。下一次会话靠它和改动概况接着做，不再从头读议题和代码；没有有效交接就按老办法自己读。
_Avoid_: 进度评论（只指格式不限的旧做法）、接手（指认领过期后另一台机器接过整个议题）

**验收依据**:
PR 验收逐条核对的那份清单。仓库的 ADR、编码规范和项目说明里的「安全与部署」节对所有 PR 都适用；关联了议题时再加议题的验收标准，没关联时加 PR 正文和从 diff 推出的声称，推出的部分写进验收报告。
_Avoid_: 验收标准（那专指议题里的验收标准）、spec

**尝试**:
交付里某个阶段的一次执行。fix / review 的每一轮、自动或人工的重试，都是一次新的尝试，旧尝试的记录保留不覆盖。
_Avoid_: attempt、重跑、轮次

**交付标记**:
宿主机写在议题上、标记一次交付开始或结束的评论，首行 `<!-- sandcastle:delivery@<交付 ID> start -->` 或 `<!-- sandcastle:delivery@<交付 ID> end <结果> -->`。控制进程重启后读它判断续用同一交付还是开新的；只认宿主机身份写的（`src/delivery-state.ts`，S08a）。
_Avoid_: 交付注释、交付评论

**产物清单**:
一份浏览器验收产物的目录档案：`.sandcastle/artifacts/<议题>/<交付>/<尝试>/` 里的 `manifest.json`，记每个文件的相对路径、sha256、字节数和绑定这次交付的 `headSha` / `reviewedSha` / `browserAt`（`src/artifacts.ts`，S08c）。落盘时用本机 ed25519 私钥签名（`~/.config/sandpipe/signing/ed25519.key`，0600、首次自动生成；签名和公钥随交付记录保存，私钥不出本机，`src/signing.ts`，#410），`sandpipe inspect` 靠它区分「文件被改」（逐文件 sha256 不符）和「清单被换」（签名不符）。校验值不符或清单缺失算校验失败，但只是证据，不参与任何门槛判定；超过 14 天随日志一起清理。
_Avoid_: 验收记录、manifest 文件

**失败事件**:
一次失败的只读记录，一行 JSON 追加写进 `.sandcastle/logs/events.jsonl`：带议题号、交付、尝试、阶段、失败类别、原因、脱敏后的证据（错误首行或 stderr 末尾几行）和耗时，有产物时带产物清单引用。先接 build 失败和门槛失败两个出口，后续片再接中断退出等；只追加、不轮转，写失败只警告，不影响流水线（`src/events.ts`，S09a）。
_Avoid_: 失败日志、错误事件

**失败类别**:
失败事件的八类分类：`code`（代码或断言失败）、`transient`（网络或服务暂时不可用）、`credential`（凭据失效）、`resource`（内存、PID、总时长或预算超限）、`policy`（策略阻断）、`cancelled`（人工取消）、`incomplete`（状态或产物不完整）、`unknown`（无法确定）。分类由纯函数按错误类型、错误文本和 stderr 信号判断，退出码不单独决定类别；判断不了的归 `unknown`。
_Avoid_: 错误类型、失败标签

**指标文件**:
控制进程每轮调度后写出的一份流水线状态快照：`.sandcastle/logs/metrics.json`，加一份内容相同的 Prometheus 文本格式 `metrics.prom`（`sandpipe_` 前缀，给 node_exporter 的 textfile collector 读，不开 HTTP 端点）。字段（在跑、队列、最近 24 小时合并数 / stuck 数 / 按类别失败数 / 平均交付耗时、当天 token）全部从本地文件算出，是派生视图不是真相源，缺文件坏行按「没有」；合并记录单独追加写 `merges.jsonl`（`src/metrics.ts`，#374 子议题 2）。
_Avoid_: 监控数据、监控端点

**首次过门槛率**:
趋势指标卡之一（控制台二期 C5，#1033）：窗口内合并的议题里，合并那次交付没有挂过 gate 失败事件的比例。分母按议题去重，交付按 delivery id 去重（同一交付重试多次只算一次，任一尝试挂过门槛就不算首次过）；合并交付取不到的议题按不通过（fail-closed），窗口内没有合并时显示「—」（`src/console/trends.ts`）。
_Avoid_: 一次通过率、绿灯率

**需人工介入的议题**:
趋势指标卡之一（#1033；#1156 起按议题去重、由「人工介入次数」改名，英文 Issues needing a human，单位「个」）：窗口内需要人介入过的议题数——notify 为 stuck 或 leftForHuman、且不满足 `isAwaitingHuman` 的失败事件（等人合并、policy 阻断不算——#1210 起与失败口径统一，复用 timeline.ts 的 `isAwaitingHuman`；rebase / 合并阶段真留给人救的才计），加上 console-actions 日志里 `decide` 且成功的行（两类都代表人被叫来拿主意），同一议题只算一次，没有 issue / target 的行不计。
_Avoid_: 人工介入次数（旧名，按事件条数的老口径）、人工成本、打断数

**中位周期**:
趋势指标卡之一（#1033）：窗口内各次合并的「合并时刻 − 该议题在这次合并之前、上一次合并之后（没有上一次合并就不限）最早一次交付的开工时刻」（开工时刻取交付 ID 尾部的 14 位 UTC 时间戳，开工须严格早于合并；同一议题重开再合并时不跨上一次合并往前算）的中位数；取不到起点交付的合并跳过，全部取不到或窗口内没有合并时显示「—」，偶数个样本取中间两个的平均。
_Avoid_: 平均耗时、交付时长

**队列快照**:
控制进程每轮调度后写出的 `.sandcastle/logs/queue.json`：每个候选议题的状态（`scheduled` / `skipped` / `running`）和 skipped 议题没开工的原因（`reason.kind` 与 plan() 的一处跳过日志一一对应）。空位占满、没调度的一轮沿用上一轮快照、只刷新在跑的议题；写失败只警告、不挡调度，读回对坏文件按「没有」、未知原因整条丢（`src/queue-snapshot.ts`，#687；控制台读它，#688）。
_Avoid_: 队列文件、排队记录

**已结束（快照未更新）（ended）**:
控制台队列面板的派生行态（`queue-panel.ts`，#1182）：队列快照里 `running`、但对应交付记录已收尾（phase `ended`）或 PR 已合并的议题行。快照由控制器每轮调度落盘，交付收尾后可能来不及更新（沿用上一轮快照的 running 行），面板按交付记录交叉核对改画这一态——只改状态、原因照旧，不算进「在跑 {n}」计数；快照过期与否都核对（fresh 快照里也有假在跑）。交付记录读不到时按「没结束」处理、照旧显示在跑（fail-closed）。跳过原因引用到已结束议题时句尾缀「（该议题已结束）」。
_Avoid_: 已合并（只有 PR 已合并一种情形）、已关闭（那是议题状态）、完成（快照还没更新，不保证走完了全流程）

**脱敏**:
诊断和日志里只说凭据存在、不回显原值；离开流水线的文字（平台上的评论和正文、通知、报错）里已知的敏感值替换成 `***`（`src/redact.ts`，S05a）。doctor 的凭据类检查（如 remote URL 带凭据）detail / fix 只描述形状，不写 URL、用户名或 token 本身；webhook 通知的警告里也不出现 URL。
_Avoid_: 打码、遮蔽、redacted

**环境指纹**:
一次运行所处环境的只读记录：镜像 ID、架构、Containerfile 哈希（工具链）、配置指纹、lockfile 哈希，逐行写进 `.sandcastle/logs/env.jsonl`，只记录、不拦截。Linux 依赖缓存的键（缓存键）由 linux 平台、架构加上这几项的哈希组成，任意一项变了键就变。
_Avoid_: 环境信息、机器指纹、环境 ID

**依赖缓存**:
配了 `install.cache.paths` 后，容器里装出来的依赖按 Linux 缓存键存进用户缓存目录（不在 `.sandcastle/` 里），下次命中恢复进各自的 worktree、省一次冷安装；只缓存容器里装出来的包，宿主机的原生包不复用。`env.jsonl` 的 `kind: "sandbox"` 记录里命中记 `hot`、未命中记 `cold`、没配置记 `off`。回滚 = 删缓存目录或去掉配置。
_Avoid_: 包缓存、node_modules 缓存、制品库（artifact registry）

**租约**:
控制进程对 `.sandcastle/logs/run.lock` 的持有记录：pid、host、进程启动时间、拿锁时间和最近心跳（`src/lease.ts`，S10a）。接管只看 pid 死没死和进程启动时间对不对：pid 死了、或活着但启动时间不同（PID 被复用）才接管；另一台机器上的租约一律不接管，心跳停滞也不是接管理由（活着的进程可能只是卡住了）。旧格式（文件里只有一个 pid）按同 host、启动时间未知处理。
_Avoid_: 运行锁记录、心跳锁

**测试服务**:
`isolation.services` 声明的共享服务容器（postgres / redis 各一），给每个议题的租户提供独立数据。容器名 `sandpipe-svc-<仓库哈希>-<服务>-<pid>`，按 `sandpipe.repo`（仓库哈希）、`sandpipe.owner`（`pid@host`）、`sandpipe.service`、`sandpipe.machine`（`machineId()` 的稳定机器标识，取不到不打，#628）四个 label 归属；属主进程正常退出时删除，异常退出后由下次启动（`ensureServices` 之前）和 `sandpipe gc` 按 label 回收——「已过 `sandpipe.expires`」或「owner 不是当前进程且本仓库无有效租约」算遗留，owner 在别的主机上的报错退出、不共用项目网络：容器和本机都带 `sandpipe.machine` 时只比它（hostname 变了也算同机、照常回收，#628），缺一边才退回比 owner 的 host（`src/sandbox/services.ts`，S07b / S07d、ADR 0011）。`mode: "perTicket"`（S07e、#318）改为一个议题一个容器：名字 `sandpipe-svc-<仓库哈希>-<服务>-<租户名>`，label 在共享四个之外加 `sandpipe.issue` / `sandpipe.tenant` / `sandpipe.expires`，沙箱按容器名访问，交付结束整个 `podman rm -f`，异常退出后按 expires 由下次启动和 gc 回收。
_Avoid_: 测试数据库、依赖服务、docker services

**Runner**:
GitLab 侧跑 CI 作业的 Runner：`sandpipe runner setup` 在跑控制进程的机器上围绕 Podman 起容器并注册项目级 Runner（带 `sandpipe` 标签）；doctor 核对有没有项目可用的在线 Runner（含群组、共享，暂停的不算），没有就提醒（检查会一直排队到超时）。
_Avoid_: 执行器、CI 节点、构建机

**租户**:
每个议题在共享测试服务里独立的一份数据：PostgreSQL 的库加同名角色、Redis 的 ACL 用户加键前缀。名字由仓库哈希、议题号、建租户时的 UTC 时间戳和随机后缀生成（`sp_` 开头，`src/services.ts`，S07a、ADR 0011），main 兜底检查的议题号记 `main`；凭据只在控制进程内存里。租户在每次 build / rebase / main 兜底检查建沙箱之前创建（`src/sandbox/services.ts` 的 `createTenants`，S07c、#316），连接串并进沙箱 env（项目 env 后并、可覆盖），名字记进交付状态的 `services` 字段（main 兜底检查不写、rebase 追加）；创建中途任何一步失败时按已完成的步骤逆序回滚，正在失败的那个服务的租户也计入（pg 的角色建好、后续语句失败时它还不在列表里），错误写明失败的服务与步骤（S07d、#317）；交付结束删除（单个失败只警告），shared 模式的残留随共享容器在进程退出时消失；服务配成 `perTicket` 时（S07e、#318）租户落在自己的容器里——host 是容器名，交付结束时整个容器删除，异常退出的残留按 `sandpipe.expires` 由下次启动和 gc 回收。
_Avoid_: 命名空间、schema

**威胁模型**:
系统梳理「保护哪些资产、防哪些攻击者、每条边界靠什么机制、哪些不承诺」的文档（ADR 0012 决定，`docs/security` 中英两份给用户看）。资产包括凭据、宿主机仓库的写权限、其他议题的代码和测试数据、验收产物；攻击者按恶意议题内容、被注入的依赖、被诱导的 agent 三类算；明确不承诺强多租户。
_Avoid_: 安全说明、安全清单

**隔离边界**:
威胁模型里的一条具体承诺：某个资产在某类攻击者面前由什么机制保护（跨议题文件、跨议题数据库、宿主网络、凭据不外泄、受保护路径、产物清单），对应配置项（`runPolicy.mounts` / `network` / `credentials`、`protectedPaths`、可信作者）和验证方式。加宽或收窄一条边界是改 ADR 0012 的决定，不只是局部配置问题。
_Avoid_: 沙箱边界（那指决定边界的受保护代码，ADR 0008）、安全边界

**隔离探针**:
在真容器里验证隔离边界的测试（#412 起，`test/probes/`）：按生产口径起临时仓库、两个议题的 worktree、沙箱和服务容器，断言边界真的挡住跨议题访问。默认 `npx vitest run`（含 CI）整组跳过、不调 podman，人在装了 Podman 的宿主机上设 `SANDPIPE_PROBES=1` 实跑（步骤见 `docs/internal/e2e-plan.md`「P. 隔离探针」）。已覆盖跨议题文件、跨议题数据库、宿主网络、凭据（env / 文件 / 进程参数）四条边界，其余边界陆续补。
_Avoid_: e2e、渗透测试

**范围**:
多人同仓库并行时每个控制进程只处理的那部分议题（#370、ADR 0014）：`label:<标签名>` 按标签、`assignee:<登录名>` 按指派人划分、也接没指派人的议题（已指派给别人的不碰，#456；`assignee:@me` 是本机 `gh` / `glab` 登录的账号，推荐写法；最多写一个），逗号分隔多项表示「且」。来源每人本地设——`.sandcastle/.env` 的 `SANDCASTLE_SCOPE`（不提交）或 `sandpipe run --scope`（命令行优先），不写进提交的配置；共享配置只放 `scope.required` 团队规则（没设范围就拒绝启动）。范围外的议题完全不碰（不 prep、不评论、不加减标签），main-broken、flaky 这类仓库级议题不受限制；没设范围时行为和单人使用一样（`src/scope.ts`）。
_Avoid_: 过滤器、分区（partition）

**指定议题名单**:
把控制进程限制在指定议题上的名单（#874，范围热更新）：配置目录下的 `.sandcastle/only.txt`（逗号或换行分隔，`#` 开头的整行是注释），存在时整体顶替环境变量 `SANDCASTLE_ONLY`（那只是初始值，每轮重读文件，改名单不用重启、下一轮生效），空文件等于不限范围；解析不出时沿用上一轮名单，上一轮不限范围就暂停领新议题（fail-closed，不放开）。被选议题拆出的子议题自动算进名单。和 **范围** 不同：范围按标签 / 指派人划分多人分工，名单只管本机这一轮做哪些议题。#1058 起控制台设置页可以直接编辑它：勾选当前开着的议题，确认后原子写（先写临时文件再改名顶替），议题号去重升序、手写注释原样保留，一个都没勾不发保存（`src/only-scope.ts`）。
_Avoid_: 黑名单、白名单

**认领**:
范围重叠的多台机器抢同一个议题时的互斥（#370、ADR 0014）：控制进程开工前（prep 前、实现 start 前、恢复 merging 前、PR 验收起会话前（评论发到 PR 上））以宿主机身份在议题上发一条带隐藏标记 `<!-- sandcastle:claim by=<认领者> at=<时间> -->` 的评论，重读后最早一条有效认领（可信作者发的、同一认领者后面没有释放、没过期——单个议题时长上限加 30 分钟，无心跳）不是自己的就放弃并补发释放；结束时（实现结束、prep 各出口、验收会话结束）发 `<!-- sandcastle:release by=<认领者> -->`。认领者 = 主机名 + 仓库绝对路径 sha256 前 8 位，不带 pid，同一台机器同一个 clone 重启后还认得是自己的；只在设了范围时认领，agent 身份写的不算（`src/claim.ts`）；持有方的认领过期后，别的控制进程认领即接手：评论写明接手了谁、何时认领，并附对方的 release 标记，接手的机器从远端议题分支续跑、不重开 PR（#404）。
_Avoid_: 锁（跨机器不靠运行锁，`src/lease.ts` 只管本机）、指派

**目标分支**:
一个议题做完后合进的分支，按优先级解析（#582、ADR 0016）：议题上的 `branch:<分支名>` 标签 > 配置 `branches` 规则（按 assignee 或 label 匹配、按顺序第一条命中生效） > `baseBranch`。多个 `branch:` 标签或不合法的分支名直接报错，不猜；都没有时回落 `baseBranch`，行为与不配时完全一样（`src/target-branch.ts`）。
_Avoid_: 目标 ref、合并目标

**集成分支**:
一批议题的目标分支：改动先聚在这里一起验证，要上线时由人对 `baseBranch` 开 PR、审核后合并（`sandpipe promote <分支>`），流水线永远不自动把集成分支合进 `baseBranch`（ADR 0016）。
_Avoid_: 特性分支、发布分支

**待办清单**:
等人处理的事的一份汇总（`sandpipe todo`，只读）：stuck、pr-open（带 PR 链接）、needs-triage、main-broken 的议题，每项带链接、要做的动作和等了多久（起点取失败事件文件里对应通知事件的时间，没有退回议题的更新时间），超过 24 小时的排前并标出。套用范围，仓库级议题（main-broken、flaky）不受限。
_Avoid_: 任务列表、TODO

**控制台**:
在本机查看和操作流水线状态的界面（`sandpipe ui`）。它不保存任何状态，以本地运行记录和平台为准；页面上的操作只是现有命令（取消、重试、恢复、清除限额等）的另一个入口。和 `sandpipe report` 不同：report 生成可以存档、转发的静态快照，控制台是实时的。
_Avoid_: 仪表盘、dashboard、看板

**工厂总览**:
跨项目的一层视图（父议题 #1309）：把本机登记的多个 sandpipe 项目放在一起看。登记文件 `~/.config/sandpipe/projects.json`（设了 `XDG_CONFIG_HOME` 就在那下面）记每项的绝对路径和可选显示名，由 `sandpipe projects add|remove|list` 维护；「sandpipe 项目」指目录下有 `.sandcastle/sandcastle.config.ts` 的项目。总览页面挂在控制台里。
_Avoid_: 全局视图、多项目面板

**回滚率**:
一段时间窗里被 revert 的合并占比（#1319，工厂总览）：分母是控制器合并记录（`.sandcastle/logs/merges.jsonl`）里 `at` 落在窗内的合并，分子是其中 PR 号出现在回滚记录（`.sandcastle/logs/reverts.json`，控制器每轮扫默认分支提交信息得到，`src/reverts.ts`）且 revert 时间不早于合并时间的；窗内零合并不出比值、显示为没有。控制台只读这两份现成文件，不跑 git（ADR 0018）。
_Avoid_: 失败率、回退率

**一句话派活**:
从控制台页面的一个输入框创建议题（父议题 #1310）：一句话生成草稿（标题、正文、标签），交给人确认后由 prep 会话补全验收标准再进流水线。纯函数在 `src/console/dispatch.ts`；只在控制台绑本机地址时启用，`console.dispatchOnRemote` 是给非本机监听留的显式开关（默认关闭）。
_Avoid_: 快速建单、一键派活

**槽位状态（slotState）**:
控制器写给交付状态快照（`.sandcastle/logs/deliveries/<议题>.json`）的占用口径字段（#1155 评审决定）：`working` 会话或门槛正在跑、`gate-queued` 排在门槛队里（**占槽位**）、`ci-waiting` PR 已开、在等 forge 检查（不占）。控制台的「运行中」计数与执行槽位占用只数 working + gate-queued；状态文件没写这个字段的旧快照一律照占槽位算，控制台只读、不做任何推断（不凭日志 mtime 猜）。控制器在开工 / 排门槛 / 门槛开跑 / 开 PR / CI 过了这几个点落盘（`src/delivery-state.ts` 的 `markSlotState`）。
_Avoid_: 槽位推断、运行状态猜测

**等 CI**:
交付的 PR 已开出、在等 forge 检查（`slotState: "ci-waiting"`，#1155 评审决定）。等 CI 的交付还活着（对应的沙箱与 worktree 不标遗留），但**不占实现槽位**：顶栏在「运行中 N / max」旁边单独显「等 CI N」，槽位卡里灰字格子「等 CI（不占空位）」排整页最后。
_Avoid_: 等门槛（那是指 gate 队列）、CI 排队

**遗留交付（leftover）**:
控制台不再算「在跑」的未结束交付记录（`run-panel.ts` 的 `isStaleRecord` 在服务端判，页面不算）：控制器不在线且记录开始时间超过 24 小时的（#1138，old，画「上次记录 #n · 控制器不在线」）；或交付状态 `resource.owner` 记着已失效控制器的——owner 不是当前有效租约持有者即控制器已重启（#1161，restarted，ADR 0014 的 `ownerStale` 整串比对，画「遗留 #n（控制器已重启）」）。两条判定分开算、不合并：没有有效租约时不比 owner，只走 24 小时规则；owner 是当前租约持有者的照旧算在跑。遗留的不进顶栏在跑数、执行槽位、依赖图、议题页「在跑」，`/api/infra` 也不数它，队列面板里以它为占用方的文件冲突行改口「占用方是遗留交付（控制器已重启），等控制器收尾」；对应沙箱 / worktree 照 #1122 规则标「遗留」（只提醒），收尾归控制器（#1137）。
_Avoid_: 在跑（遗留的不算）、失败（控制器重启不是交付失败）、僵尸进程

**人工决定**:
人对一个卡住的议题拍板：从 agent 列出的选项里选一个（或自己写），议题上留一条「决定：X」评论，议题随之回到队列。和 **代拍板** 不同：代拍板是 agent 在实现时替人做的设计决定，议题上记为 `sandcastle:decided`。
_Avoid_: 人工审批、人工确认

**放行**:
人对一条开着的 PR 确认受保护路径的改动：给 PR 关联的**议题**打 `sandcastle:allow-protected` 标签（流水线只在议题上读它，`protectedGrant`；且要求标签是有写权限的人打的、agent 打的不算），并给 PR 留一条「经控制台放行」评论留痕。只放行该议题实现指引 `- **Protected**` 列出的路径，合并条件不变——不自动合并、也不重新过门槛。#1059 起控制台也能放行：经待办缓存把 PR 号映射回关联议题，映射不上拒绝（fail-closed）；在 GitHub 上手动给议题打标签效果相同。和 **人工决定** 不同：决定让议题回到队列重跑，放行只是解除 Protected 路径的写限制、不改变议题的去向。
_Avoid_: 白名单、批准合并

**通知级别**:
主动通知按要不要人出手分三级：**需要动作**（不处理流水线就停在那里，如 stuck、main 坏了、PR 等合并、控制进程崩溃）、**提醒**（流水线在降速或空转，如限额、预算、同类临时错误反复出现）、**信息**（正常退出、每日摘要、测试消息）。默认只推前两级：信息级里 digest 只进摘要、test 只作测试消息，exited 不推送。同一议题同一类事件在 `notify.dedupeMinutes`（默认 60 分钟）内只推一次，运行级事件按事件去重，limited 按模型档案去重；stuck 超过 `notify.remindStuckHours`（默认 4 小时）、PR 等合并超过 `notify.remindPrHours`（默认 2 小时）仍没处理就再催一次，之后每 `notify.remindEveryHours`（默认 24 小时）一次，直到人处理，状态在 `.sandcastle/logs/notify-state.json`。
_Avoid_: 告警等级、优先级
