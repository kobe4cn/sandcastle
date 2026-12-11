# sandpipe：开发说明

使用说明见 README.md（英文）和 README.zh-CN.md（中文），会随安装包发布。这份只在私有仓库里。

## 文档的语言

- 给人看的手册（README、`docs/config`、`docs/onboarding-checklist`、`docs/security`、`docs/ecs-sandbox`、`docs/team-guide`）中英各一份：`X.md` 是英文，`X.zh-CN.md` 是中文。改一份就同步另一份；`test/docs-i18n.test.ts` 检查两份的标题结构和表格行数一致。
- 给 agent 看的（`prompts/`、`claude/`）只有一份，不翻译。
- `docs/internal/` 是内部文档（设计说明、测试计划），只用中文，不发布。
- 代码注释中英对照：模块头和 JSDoc 先写中文、再写对应的英文（JSDoc 会进 `dist/types/` 的声明文件）；短注释写成 `// 中文 / English`。`npm run check:comments` 列出不合格的注释，`test/comments.test.ts` 在 `npm test` 里检查（范围是 `src/`、`scripts/`、`claude/hooks/`，测试文件不查）。

在 [`@ai-hero/sandcastle`](https://github.com/mattpocock/sandcastle)（沙箱、跑 agent、worktree）之上的 issue → PR → 合并流水线，
从 duckdb_crm 的 `.sandcastle/` 抽出来：prep 拆票写指引、确定性排期（blocker、同文件冲突）、implement + review（revise 打回）、
测试门槛（选测、偶发失败重跑与开票）、自动合并与 rebase 补救、PR 打回、接手外部 PR、按阶段配模型、上下文预算 hook。

## 结构

| 路径 | 内容 |
|---|---|
| `src/cli.ts` | 命令行入口：`run`（默认）、`onboard`、`doctor`、`baseline` |
| `src/doctor.ts` | 跑之前的检查：配置、宿主机 env 文件、PROJECT.md、浏览器验收（有网页界面时）、合并条件（有 CI workflow 却设了 `checks: "none"` 时警告）、受保护路径（列出配置的正则）、缺口清单、models.json、.env、平台登录与权限、agent 的 token（配了 `agentApp` 时现签一个探权限）与 agent 身份（和宿主机不是同一个账号）、标签、Sandcastle 票的 Blocked by 引用、开着的 main-broken 票、分票范围（`scope.required` 打开而没设时报错）、其他控制进程的活跃认领、远端分支、镜像、机器资源（CPU / 内存 vs maxParallel）、hook、.gitignore |
| `src/main.ts` | 编排（调度、build、land）。不含项目细节，不直接调 gh |
| `src/detect.ts` `src/onboard.ts` `src/open-questions.ts` `prompts/onboard.md` | 接入新项目：探测、生成配置、agent 补全 PROJECT.md 并写缺口清单，校验清单格式和「写到哪」的节名 |
| `src/claude-conflict.ts` | onboard / update 遇到 `.claude/` 下本工具的文件和模板不同时：显示差异，问保留 / 覆盖 / 另存 `.new` |
| `src/forge.ts` | **Forge** 接口：托管平台上的 issue / 标签 / PR / 合并；`viewerLogin`（宿主机登录名）和 `bodiesBy`（按登录名过滤评论正文，评论标记用，#189）、`labelActor`（最近一次给票打某个标签的人，trusted 标签查是谁打的，#190——GitHub、GitLab 都实现了，#192）、`tokenLogin`（token 属于哪个登录名，doctor 核对 agent 身份用，#191——GitHub、GitLab 都实现了，#192）、`issue`（读一张票的标题与正文）与 `prReviewComments`（PR / MR 的行内审查意见，按时间先后）、可选 `commentIssueAs`（用 agent App 的 token 代发 issue 评论，只有 GitHub 实现，#309）、可选 `listAllOpenPrs`（全部 open PR 的元数据，PR 验收用）与 `prLabels`（实时读 PR 标签），只有 GitHub 实现（#655） |
| `src/forges/github.ts` | GitHub 实现（gh CLI） |
| `src/forges/gitlab.ts` | GitLab 实现（glab CLI；登录检查、标签、issue 与评论、`repoPermission`、MR 的查找 / 新建 / 读写描述 / 评论 / 合并 / 检查（pipeline job）/ 能否合并、截图附件上传、`agentGuide`） |
| `src/merge-checks.ts` | 合并前等 forge 检查（CI）：检查结果归类、带超时的轮询 |
| `src/browser-gate.ts` | 浏览器验收作为合并的硬条件：哪些改动算改了页面、验收缺什么、验收之后（revise / fix / rebase 解冲突）改了页面算截图过期、留不留 PR |
| `src/trust.ts` | 票作者可不可信：机器人、`trustedAuthors` 白名单、仓库权限 admin / write（`createTrust`，按登录名缓存 1 小时，404 算 none），agent 身份（`agentLogin`，剥 `app/` 前缀和 `[bot]` 后缀再比，`isAgentLogin`）例外、即使是 bot 也不可信（#190）；`needsHold` 先判作者，可信直接放行（不看标签，#197），作者不可信时带 `sandcastle:trusted` 的票才看标签是谁打的（`labelOk`：`labelActorOk` 判 timeline 里最近打标签的人——宿主机身份或有 admin / write 才算，bot 和白名单不另算，查不到按无效），不带标签照旧挡。main.ts 的 `holdUntrusted` 在 prep / plan 里用它挡票；`reopenRequestedRevisions` 用它过滤评论，只认可信作者在 PR 上写的 `/sandcastle`、Request changes（agent 身份不算）。issue 上的评论标记（代拍板、评审已过、reprep、限额等待）不走它：由 main.ts 的 `hostBodies` / `decidedBodies` 经 `src/forge.ts` 的 `bodiesBy` 按登录名过滤，只认宿主机身份（`viewerLogin`）写的，代拍板另认 `agentLogin`（#189） |
| `src/protected-paths.ts` | 受保护路径作为合并关卡：票的 diff 里哪些文件命中 `protectedPaths`、各命中哪条规则、挡不挡合并（取不到 diff 时 fail-closed）；票实现指引 `- **Protected**` 允许的路径（`allowedProtected` / `splitAllowed`）和 PR 正文 Protected paths 一节（`allowedSection`，rebase 后补报新命中也用它） |
| `src/merge-flow.ts` | 合并收尾的编排：等检查（不占空位、放开宿主机锁）→ 合并 → 分支保护 / rebase 补救 → 留 PR；依赖由 main.ts 注入 |
| `src/profile.ts` | **ProjectProfile**：项目配置（测试隔离、门槛、安装、一致性检查、文案）与默认值 |
| `src/services.ts` | 测试服务的声明配置与每票租户的纯逻辑（S07a、#210、ADR 0011）：`resolveServices` 校验 `isolation.services` 并填默认值（配了自定义 sandbox 报错）；`tenantName` / `parseTenantName` 生成和反解 `sp_<仓库哈希>_<票号>_<UTC 时间戳>_<随机>`；`pgTenantSql` / `pgInitSql` / `pgDropSql`、`redisTenantAcl` / `redisInitAcl` / `redisDropAcl` 渲染租户的 SQL 和 ACL 文本（密码只在文本里，经 stdin 进容器）；`tenantEnv` 生成进沙箱的连接环境变量、`newPassword` 生成内存里的随机密码；`SERVICE_PORTS` 是两种服务的默认端口（`tenantEnv` 和沙箱内可达检查共用），`reachScript`（S07c、#316）渲染在沙箱内探测各服务 host:port 的 `node -e` 脚本（TCP 连接、5 秒超时、失败写 ECONNREFUSED）。起容器在 S07b 的 `src/sandbox/services.ts`（受保护），本模块不受保护 |
| `src/sandbox/` | 沙箱运行策略 runPolicy 的解析与能力三态检查（S01a/S01b、#204、ADR 0008）：`policy.ts` 的 `resolveRunPolicy` 只认 `mode` / `resources` / `timeouts` / `mounts` / `network` / `credentials`（子对象里的未知键、不认识的枚举值、非正整数、非字符串数组都报带字段路径的配置错误，`cpus` 允许正小数），填上默认 `mode: "compat"`；经 `resolveProject` 接进配置加载，run / doctor 启动前报错。`capabilities.ts` 的 `checkCapabilities` / `blockingCapabilities` / `formatBlocking` 按 provider 给配了的项标三态（已实施 / 不支持 / 未验证），enforce 下非已实施项让 run 在开任何会话之前拒绝启动（compat 不拦）。`credentials.ts`（S05d1、#253）是阶段凭据允许清单的纯逻辑：`CREDENTIAL_PHASES`（models.ts 的 PHASES 加 gate，刻意不写回 PHASES 免得 models.json 要配 `phases.gate`）和 `phaseCredentials`（凭据全集由调用方传入；allow 写了的阶段只拿列出的键、没写的拿全集、容器级只留所有阶段都允许的键，输出排序去重），解析在 `policy.ts` 的 `credentials.allow`，接线在 S05d2、doctor 展示在 S05d3。`podman.ts`（S02、#205）是仓库内的 Podman provider：配了 `memoryMb` / `pids` 时 `profile.ts` 的 `defaultSandbox` 换成它，`podman run` 带 `--memory`（swap 同值）/ `--pids-limit` / `--init`，exec 非零退出时读容器 cgroup 的 `memory.events` / `pids.events` 判定是否资源超限（`runArgs` / `parseCounters` / `describeLimitHit` 是纯函数）；上游接受这些选项后（#220）改成薄包装。超时、挂载、网络的施加留给后续分片。整个目录在受保护路径里；`network.ts`（S04b、#219）：`network.mode` 为 internal 时的出口代理——白名单 `BASE_ALLOW` 加 `extraHosts`（models.json 的 `ANTHROPIC_BASE_URL` 与 git remote 主机）、代理脚本 `PROXY_SOURCE`（只放行白名单 443 的 CONNECT）、`ensureEgress`（每进程建一次 internal 网络和代理容器）、`proxyEnv`、`startHostProxy`（E3b-2、#556：ECS 下控制进程把 `PROXY_SOURCE` 当宿主机子进程跑、每进程只起一次，internal 任务经控制进程私有 IP 的 3128 端口访问）；doctor 的网络一行用 `networkScope`；`services.ts`（S07b、#315、ADR 0011）是共享服务容器：`serviceNetwork` / `serviceContainerName` / `serviceLabels` / `serviceRunArgs` 纯函数（internal 接 egress 网络、default 建 `sandpipe-svc-*` 普通网络，容器打 `sandpipe.repo` / `sandpipe.owner` / `sandpipe.service` 三个 label、`--network-alias <kind>`），`ensureServices` 每进程起一次容器并每秒轮询就绪（postgres `pg_isready -h 127.0.0.1`、redis 等 `PONG`，最多 60 秒）、就绪后经 stdin 做管理员初始化（postgres `pgInitSql`、redis `redisInitAcl`，管理员密码 `newPassword` 生成、`registerSecret` 登记脱敏，除 postgres 的 `-e POSTGRES_PASSWORD` 外不进命令行），失败的报错统一过 `redactKnown`、`podmanRun`（默认 Podman 实现）也先脱敏再拼错误；`hasDeclaredServices` 是 main 起容器和 profile 改接服务网络共用的「声明了服务」判断；`createTenants` / `dropTenants` / `Tenant`（S07c、#316）是每票租户的容器侧操作：`createTenants` 经 stdin 给每个声明且已起的服务建租户（密码 `newPassword` 生成、`registerSecret` 登记，连接串 `tenantEnv` 生成，中途失败把已建的按逆序回滚），`dropTenants` 逐个删、单个失败只警告不抛；退出清理走 `podman.ts` 的 `trackContainer`，main.ts 启动时在 gate.services 预检后接线；`preview.ts` 是动态预览（S11d，#285）：`sandpipe preview <票号>` 按挂载的工作区找本仓库这张票正在跑的沙箱（`pickSandbox`），按 `preview.command` 起应用、在沙箱里探测端口，再起预览网关容器（`gatewayRunArgs`：`--rm`、只映射 127.0.0.1 随机端口、加固参数，internal 网络时先接 `sandpipe-egress`）；网关脚本 `GATEWAY_SOURCE` 校验 token 的 sha256（容器 env 只有哈希）、首次访问换 HttpOnly cookie、转发前去掉预览 cookie、到期回 410、每个请求记 AUTH / ALLOW / DENY / EXPIRED；`--close` 走 `closePreview`（只删本仓库的），沙箱 close 和退出钩子连同网关一起删；`outputs.ts`（S13，#216）是 isolated provider（Daytona 等远程沙箱）下取回没提交的产出：`pullOutputs` 在沙箱里把 `.pr-notes/`、`.browser-check/` 打成 tgz 经 base64 从 stdout 取回，解到宿主机临时目录并删掉符号链接，main.ts 的 `outputsDir` 按 provider 的 tag 决定读 worktree 还是这份副本；`daytona.ts`（S13，#216）包上游 isolated 的 daytona provider：`daytonaSandbox` 读宿主机密钥（`readApiKey`）、用 Containerfile 建镜像、给沙箱打 `sandpipe.repo` / `sandpipe.run` 标签，工厂上挂 `reapOrphans`（`orphansOf` 挑本仓库其他运行的沙箱删掉），main.ts 拿到运行锁后调一次；`ecs.ts`（E1c、#497、ADR 0015）是第三种隔离型 provider：`ecsSandbox` 从 CloudFormation 栈 Outputs 拿集群 / 子网 / 任务安全组、按 `opts.image` 在任务定义里定容器名（`image` / `taskDefinition` 都不给时走 `ecs-image.ts` 的自动构建注册，E1d、#498），RunTask 起每票一个的 Fargate 任务（任务环境只放执行服务令牌的 sha256），轮询到 RUNNING 拿私有 IP、等 #496 的执行服务就绪后提供 exec（NDJSON 逐行）、tar / file 拷入拷出和 StopTask 关闭，`reapOrphans` 停本仓库其他运行的任务；`EcsExecLimits.networkMode` 为 internal 时（E3b-2、#556）RunTask 改走栈输出的私有子网（`PrivateSubnetIds`）和 internal 任务安全组、不配公网 IP，任务环境变量加 `proxyEnv`（地址取 `proxyHost`，不填走 IMDSv2 的 `local-ipv4`），白名单代理经 `startHostProxy` 起在宿主机，default 模式照旧；三个 AWS SDK 动态 import（ecr 只在自动构建路径加载）、缺了给安装提示（已声明为可选 peer 依赖，#509）；`ecs-token-file.ts`（E3a-5、#553、ADR 0015）是执行服务令牌的本机副本：`tokenDir`（`${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens`）、`taskIdOf`（任务 ARN 最后一段、按字母数字连字符校验）、`writeEcsToken`（目录 0700、临时文件 0600 后 rename）/ `readEcsToken` / `removeEcsToken`，`ecs.ts` 的 create 就绪后写、close 与 reapOrphans 删，`preview.ts` 的 `openEcsPreview` 读它经执行服务后台起 `preview.command`；`ecs-image.ts`（E1d、#498）是 ECS 的镜像与任务定义自动化：`fargateSize` 把 cpus / 内存向上取到 Fargate 合法组合（超上限报错中英）、`derivedContainerfile` / `imageTag` 派生 Containerfile（项目的加执行服务脚本的 COPY 和 node 的 ENTRYPOINT）并按 sha256 内容哈希打标签、`ensureImage` 用 BatchGetImage 查标签已有即跳过，否则宿主机 podman（没有再 docker）login（密码只走 `--password-stdin` 的 stdin，registerSecret 登记脱敏）/ build（`--platform` + `--build-context sandpipe=<assets>`）/ push（各一行耗时日志中英，失败报错先过 redactKnown）、`ensureTaskDefinition` 按族名 `sandpipe-<repo 前 8 位>` DescribeTaskDefinition 比对镜像 / cpu / 内存 / 架构，一致复用否则 RegisterTaskDefinition、`spawnExec` 是默认命令执行器（命令不存在按 127） |
| `src/agent-token.ts` | agent 的 GitHub 凭据（#185 之一、#188）：`createAgentTokenSource` 宿主机用 GitHub App 私钥签 RS256 JWT（iat−60s / exp+9min、iss=appId）、`POST /app/installations/{id}/access_tokens`（body 只带仓库名不带 owner）换只限本仓库的安装 token，按 `expires_at` 缓存、离过期不到 10 分钟重签、并发 get 共用一次签名；main.ts 每个会话前取一个，经 `agentFor` 的 stdin 凭据行交给 agent，私钥和 token 不进容器、不进命令行（ADR 0004） |
| `src/redact.ts` | 已知敏感值的统一脱敏（#236，S05a）：`redactSecrets` 纯函数（长值先换、少于 8 字符跳过）、`registerSecret` 运行期登记（.env 各项、通知 URL、agentApp 现签的 token，只增不删）、`setRedaction` / `redactKnown` 开关、`redactingForge` 包装 forge 八个写文字的方法（含 commentIssueAs 的正文）；main.ts 出口挂接，lifecycle.ts 的 `errorLine` / `logErrorDetail` 也过它 |
| `src/notify.ts` | 主动通知（可选 webhook，`notify.env`）：`readNotifyUrl` 从 `.sandcastle/.env` 读 URL、`createNotifier` POST 一条 JSON（text / event / issue / url / reason）；票 stuck、留 PR 给人、main-broken、撞限额等待、prep 撞限额 / stuck、磁盘不足、当天预算到上限、连续调度失败（#397，去重判定在 alerts.ts）、控制进程退出（#398 的 `exited`：Ctrl-C / SIGTERM 走 `lifecycle.ts` `onInterrupt` 的 beforeExit——先 await 通知再退出、`capWait` 封顶 10 秒、第二次信号不等，正常结束在 main.ts 收尾 await 一条）、每天到点的待办清单（#700 的 digest，判定与去重在 digest.ts）、run 异常退出、doctor --notify-test 时发，失败（抛错、5xx、429）等 5 秒重试一次、仍失败只警告不阻塞（crashed 和 --notify-test 不重试），URL 不进日志 |
| `src/alerts.ts` | 「需要人管」的运行级告警判定（#374 子票 4，#397）：纯函数决定磁盘不足（diskLow）、当天预算到上限（budget）、连续调度失败（scheduleFailing）发不发通知——`diskAlertText` 把磁盘预检结果拼成去重文本（只放 low / unknown 的路径和状态，不放每轮都变的 freeBytes）、`diskAlert` 按「文本变了才发」去重、`dayCapAlert` 只在「从没到变成到」的那轮发（回到上限以下后再到会再发）、`scheduleFailAlert` 只在连续第 `SCHEDULE_FAIL_MAX - 1` 轮发（第 1 轮常见自愈不发，到 max 由 crashed 覆盖）；都不带票号，主循环只调用（票 stuck、main-broken 已有渠道不在这里） |
| `src/isolation.ts` | 给 config 的 `isolation.env` / `cleanup` 用的辅助函数（从包入口导出）：读宿主机 env 文件、换宿主机地址、加库名后缀、跑回收脚本 |
| `src/leave-action.ts` | 留 PR 给人时通知的「需要你做」段（#669）：`prLink` 从票链接改写 PR 链接（GitHub `/pull/<n>`、GitLab `/-/merge_requests/<n>`，改写不了退回 `PR #<n>`）、`protectedAction` 列受保护文件加放行办法、`failuresAction` 逐行列失败项（门槛失败的具体项由 `gateFailedItems` 从 stdout 最后一条 `$ ` 命令行和其后第一行失败输出认出，认不出返回空数组、出口退回通用文案，#692）、`rerunAction` 是 merge-flow 内出口的通用 action（reason 原文 + PR 链接 + 需要人合并或处理后重跑）；纯函数不调 forge，main.ts 的 leaveForHuman 加可选 `action` 参数透传进通知，转义 / 截断 / 脱敏仍在 notify.ts / redact.ts |
| `src/stuck-action.ts` | stuck 通知的「需要你做」段（#670）：`stuckAction` 三种出口——会话上限（再 prep 后仍没做完、外部 PR 超限）列分支链接和已有提交（最多 10 条、超出注明一共几条）、要人拍板写去票上评论回复、其余共用通用重来办法（去掉 stuck 重新调度，不写 `sandpipe retry`：交付已 ended 会被拒，见 #679）；`branchUrlFromIssueUrl` 从票链接推分支链接（GitHub `/tree/<分支>`、GitLab `/-/tree/<分支>`，认不出返回 undefined）；纯函数不调 forge，main.ts 的 markStuck 加可选 `action` 参数、不传时自动带通用重来办法，转义 / 截断 / 脱敏仍在 notify.ts / redact.ts |
| `src/project-doc.ts` | 解析 `.sandcastle/PROJECT.md`、渲染提示词 |
| `prompts/` | 通用提示词模板（implement / review / prep / rebase / re-review）与共享片段（设计决定、编码规范、票的大小） |
| `src/gate-progress.ts` | 门槛进度：输出实时写进 `.sandcastle/logs/gate-*.log`、心跳、用时文案 |
| `src/log-rotate.ts` | 日志轮转（#155）：`.sandcastle/logs/` 的清理——删最后修改超过 14 天的 `.log`（会话日志、门槛日志、`errors.log`）和过期的 `errors.log.1`，`errors.log` 超过 10 MB 轮转为 `errors.log.1`（`usage.jsonl` 等数据文件不碰）；启动拿到锁后和主循环每轮各清一次，失败只警告一行 |
| `src/env-fingerprint.ts` | 环境指纹与 Linux 缓存键（S06a、#240）：镜像 ID / 宿主机架构从 podman 读、`configFingerprint`（对已解析的 {install, runPolicy} 键排序 JSON 求 sha256 前 16 位）、`lockfileHash`（认得的锁文件按文件名 + 内容一起哈希）、`cacheKey`（`linux-<arch>-<四项哈希>`，S06d 依赖缓存用）、`installError` / `installLine`（装依赖非零退出的报错带退出码和 stderr 末 5 行、装完打的一行耗时，S06c）、`recordEnv` 往 `.sandcastle/logs/env.jsonl` 追加一行；run 启动时记一条 `kind: "run"`（自定义沙箱不调 podman），只记录、不拦截，S06c / S06d 复用 `EnvRecord` 的字段 |
| `src/dep-cache.ts` | 依赖缓存（S06d、#243）：按 Linux 缓存键把容器里装出来的依赖存进用户缓存目录——`cacheRoot`（`XDG_CACHE_HOME` 或 `~/.cache` 下的 `sandpipe/<repoRoot 哈希前 12 位>/deps`）、`restoreCache`（整目录复制进各 worktree，不建符号链接、不共享目录，失败当未命中）、`saveCache`（先写 `<key>.tmp-<pid>-<随机>` 再 `renameSync` 原子改名，目标已存在或改名失败丢弃临时目录，并发只留一份完整缓存；符号链接不存）、`withoutCached`（缓存路径从 copyToWorktree 剔除，宿主机原生包不进 worktree）；存不进、恢复不了都只当没缓存走冷安装，不挡门槛，回滚 = 删缓存目录或去掉 `install.cache` |
| `src/shell.ts` | 宿主机命令（超时、远端重试） |
| `src/guide.ts` `src/pr-body.ts` `src/models.ts` | 票正文解析、空转退出原因、PR 正文、模型档案 |
| `src/limit-wait.ts` | 撞用量限额后等到重置、醒来重读 models.json 再重跑 |
| `src/budget.ts` | 花费上限（#151 单票、#152 当天）：`recordTokens` / `ticketSpend` / `daySpend` 把 `usage.jsonl` 里的记录折算成 token（有 `models` 取各模型合计、没有取主行，四项相加，`limited` 也算；`daySpend` 按本地日期只算当天的），`nextLocalMidnight` 按日历算下一个本地 0 点；`spendGate`（#373 从 runAgent 抽出，用量记录、上限、时钟、sleepUntil、日志都由调用方注入）在开会话之前先查每天上限——超了打一行日志睡到本地 0 点、醒来重读用量再查，后查单票上限——超了抛 `BudgetExceeded`，落地的失败分支和 prep 的 catch 都打 stuck |
| `src/resume-state.ts` | 评审已过的状态（#49）：标记评论的写 / 解析、重启后是否直接跑门槛 |
| `src/ticket-branch.ts` | 重新开工时旧票分支的把关（#414）：`resetStaleBranch` 在建沙箱前跑宿主机 git——相对 `origin/main` 没有自己提交的本地分支重置到最新（`@ai-hero/sandcastle` 的 createSandbox 原样复用已存在的本地分支、不看 baseBranch，旧分支会让同样的错误反复出现）；本地分支已删、只剩无提交的远端同名分支时也从 base 重建（`git worktree add` 找不到本地分支会按同名远端跟踪分支 guess-remote，又落回旧 main）；有自己提交的不动（交给 rebase 流程）、被 worktree 检出的不动、git 命令失败按不重置处理不抛错；main.ts 的 build 对自家票调用，返回 `reset` 时打一行日志；`adoptCheckpoint`（#516）把 Spot 回收前经 checkpoint 拉回的旁路 ref `refs/sandpipe/checkpoint/<分支>` 只快进地提升进票分支——被 worktree 检出时在该 worktree `merge --ff-only`、没检出走 `update-ref`，不能快进记警告不覆盖、删旁路 ref，git 失败不抛，build 在 resetStaleBranch 之前调用 |
| `src/target-branch.ts` | 票的目标分支解析（#582、ADR 0016，epic #581）：优先级票上的 `branch:<名>` 标签 > 配置 `branches` 规则 > baseBranch——`resolveTargetBranch` 纯函数（标签只按第一个冒号切，多个 `branch:` 标签或标签值不合法直接抛错不猜；规则按数组顺序第一条命中生效，assignee 比对不分大小写，assignee 与 label 都写时都要满足；都没有回落 baseBranch）、`isValidBranchName` 纯 JS 实现 `git check-ref-format --branch` 的规则（不调 git，resolveProject 是同步函数）；`BranchRule` 类型也定义在这里、profile.ts 复导出进公开接口，`resolveBranches`（profile.ts）用它校验三种错误配置（分支名不合法、既没 assignee 也没 label、等于 baseBranch）；本票不改执行行为，接线在后续子票 |
| `src/main-check.ts` | 兜底完整测试的按分支计数状态（#603、ADR 0016 + 0013，epic #585）：`.sandcastle/logs/main-check.json` 顶层是 baseBranch 的计数、`branches` 里每个集成分支一份（只加可选字段，旧文件照常读）；`parseMainCheck`（形状不对回落为空、坏项丢弃）、`branchCheck` / `withBranchCheck`（取 / 写某张分支的一份，base 走顶层、互不影响、不改入参）、`sameBranchMainBroken`（开着的 main-broken 票里筛出属于这张分支的，开票前的「已有票」和开票后的去重共用）都是纯函数，跑兜底与开票的编排在 main.ts（`noteMerged` / `runMainFullCheck`） |
| `src/sync-conflict.ts` | 集成分支同步冲突的开票去重（#605、ADR 0016）：`syncConflictMarker`（固定的正文去重标记，不随 `labels` 配置变）、`hasOpenSyncConflict` / `shouldOpenSyncConflict`（列票失败这一轮不开、同分支已有开着的票不重复开，fail-closed）都是纯函数，列票、ensureLabel、开票的编排在 main.ts（`syncIntegrationBranches`） |
| `src/blocker-branch.ts` | 依赖只认同一目标分支或 baseBranch 上的合并（#601、ADR 0016、epic #584）：`blockerLanded` 纯函数按注入的 isAncestor 判断被依赖票的合并提交是不是 `<remote>/<目标>` 或 `<remote>/<base>` 的祖先（查不到已合并 PR 按落地、与老行为一致；没有合并提交时退回比较 PR 的 base），`gitIsAncestor` 包装 `merge-base --is-ancestor`（退出码 128 也按不是祖先）；被依赖 PR 的查询（先自己分支的已合并 PR、再关联 PR 里第一个已合并带合并提交的）、按票号的缓存和目标分支 fetch 的去重在 main.ts 的 plan |
| `src/scope.ts` | 多人分票的范围（#370、ADR 0014）：`label:<标签名>` 和 `assignee:<登录名>` 写法的纯函数——`parseScope` / `resolveScope` 解析（逗号分隔是「且」，`assignee:` 最多一个，`@me` 由 resolveScope 换成本机登录账号）、`rawScope` 合并两个来源（进程环境变量在前、`.sandcastle/.env` 在后，命令行优先）、`inScope` / `listedInScope` 判票在不在范围内（标签带齐且没指派人或指派人对；main-broken、flaky 仓库级票豁免）、`scopeArg` 取命令行 `--scope`、`checkScope` + `scopeMissing` 是 `scope.required` 的拒绝启动判定与提示、`scopeLine` 启动日志第一行；cli.ts 把 `--scope` 写进进程环境变量，main.ts 列票时按 `listedInScope` 过滤、`SANDCASTLE_SCOPE` 不登记脱敏 |
| `src/claim.ts` | 多人分票的认领（#370 子票 3、ADR 0014）：范围重叠的机器抢同一张票时靠票上的认领评论互斥——`claimant` 算认领者（主机名 + 仓库绝对路径 sha256 前 8 位，不带 pid，重启后不变）、`claimMarker` / `releaseMarker` 生成隐藏标记（release 解析时兼容旧格式带 `at=`）、`claimTtlMs` 过期时长（`ticketS` 没配按 3 小时 + 30 分钟）、`claimDecision` 按评论顺序找最早一条有效认领（同一认领者后面没有 release、没过期；同一认领者后发的认领替换自己的旧认领，kill -9 后过 TTL 重启不丢——旧认领已过期时新认领排到自己这条评论的位置，不借旧位置抢回别人在过期后认领的票，旧认领还有效时保留原位置），判 mine / taken / free，`takenOver` 在判 mine 后报告接手了谁的过期认领（排在本机认领之前、多条时取最后一条；自己重启续跑不算，#404）；main.ts 的 claimTicket / releaseTicket 在 prep 前、start 前（含恢复 merging）、各结束出口接线，只在设了范围时启用，评论先经 `isTrustedAuthor` 过滤（ADR 0006） |
| `src/closed-this-run.ts` | 本次运行里已合并 / 已认定关闭的票号集合与合并后主动关票（#519）：`closes #n` 异步关票时 forge 列表滞后，刚合并的票会再被开工一次。`createClosedThisRun` 的内存集合（`note` / `has` / `filterOpen`；main.ts 模块级、活过多轮调度，不落盘 ADR 0009、只管本进程 ADR 0014）由 listIssues 统一过滤、finishMerge 合并成功与 cleanupClosedIssues 认定已关时记入；`closeAfterMerge` 先查 `issueState` 已关 / 查不到就不调 closeIssue（GitLab 的实现先评论再关、已关时会多留一条评论）、查询失败按没关照常去关、关票抛错转成 warn 结果不抛（合并已成功，抛了这张票会走失败出口被打 stuck） |
| `src/issue-lists.ts` | 列票结果的本地分组与筛选（#524）：按标签的列表接口有延迟，两次列票会看到同一张票的不同标签状态。`splitPicked` 把一次列出的 picked 票按标签分成 candidates / waiting（两组按构造互不相交，plan 不再列两次、票不会被自己的 pr-open 挡住）；`reopenCandidates` 把「pr-open 标签列表 + picked 列表 + 开着的 `sandcastle/issue-*` PR 列表」并成打回候选（PR 列表和标签列表不是同一个索引，PR 路径找到的票要仍在 picked 列表里且带 pr-open，已回流的不会重复回流）；`freshSendBacks` 筛出晚于分支最新提交的打回信号。只做列表和时间筛选，可信作者判断留在 main.ts（ADR 0006、#80） |
| `src/delivery-state.ts` | 交付标记与本地交付状态（S08a，#258）：开始 / 结束标记评论的生成与解析、交付 ID、续跑还是新开的决策、`.sandcastle/logs/deliveries/<票号>.json` 的原子读写（只记录，不参与门槛判定，ADR 0009）；建 PR 前的对账决策 `prDecision`（S08b，#259：forge 上 open / merged 优先，本地记的 PR 号不改变决定）；可选 `targetBranch` 记本票目标分支（#595，ADR 0016，目标不是 base 才写） |
| `src/artifacts.ts` | 验收产物持久化（S08c，#260，ADR 0009「本地目录 + 清单」）：浏览器验收产物存 `.sandcastle/artifacts/<票>/<交付>/<尝试>/`，`buildManifest` / `verifyManifest` 生成与校验清单（每文件相对路径、sha256、字节数，加 headSha / reviewedSha / browserAt 证据），`ArtifactStore` 接口 + `localArtifactStore` 本地目录实现（清单原子写、按 LOG_MAX_AGE_DAYS 清理；S12a 起可配 S3 镜像，见 artifact-mirror.ts） |
| `src/artifact-mirror.ts` | 产物 S3 镜像（S12a，#326）：配了 `artifacts.s3` 时 `s3Mirror` 提供 `upload`（写完清单后宿主机 `aws s3 sync` 上传产物目录）、`ensureLocal`（本地没有清单先下载回来再照常校验）和 `list`（`aws s3 ls --recursive` 列出前缀下已有的尝试，#343）；地址按目录相对 artifacts 根拼、不在根之下跳过告警，失败只告警不抛（stderr 过 `redactKnown`），S3 上的过期副本交给桶的生命周期规则 |
| `src/signing.ts` | 产物清单的 ed25519 签名（#410，#375 决定 1A）：`signingKeyDir`（`<home>/.config/sandpipe/signing`，home 可注入）、`loadOrCreateKey`（私钥 `ed25519.key` 不存在就生成——目录 0700、文件 0600——存在就读回，公钥 PEM 从私钥导出）、`signBytes` / `verifyBytes` 纯函数（base64 签名；坏签名、坏公钥返回 false 不抛）；只用 node:crypto；main.ts 的 collectBrowserCheck 落盘清单后签名（sig / publicKey 进交付记录的 artifacts，签不上只警告），ops.ts 的 inspect 经 artifacts.ts 的 `manifestSignature` 验签区分「文件被改」和「清单被换」，私钥绝不进记录、日志或沙箱；密钥轮换和 Sigstore 不做 |
| `src/events.ts` | 失败事件与分类器（S09a，#273）：`FailureClass` 八类、`FailureEvent` 结构，纯函数 `classifyFailure` 按错误类型、错误文本和 stderr 信号分类（退出码只附记、判断不了归 `unknown`，evidence 过 `redactKnown`），`appendEvent` 往 `.sandcastle/logs/events.jsonl` 追加一行（只追加、不轮转、写失败只警告），`deliveryAgeMs` 从交付 ID 推交付耗时，`readEvents` / `isFailureEvent` 读回事件（#395 从 ops.ts 挪来，ops.ts 再导出、老 import 不变，免得 status 引 metrics.ts 循环）；main.ts 的 `landTicket`（build 失败）和 `gateAndCollect`（门槛失败）两个出口接了线 |
| `src/schedule-quota.ts` | 调度轮碰到 GitHub 限流的整轮跳过（#482）：纯函数 `schedulePassQuota(e, failures, max?)` 取错误文本（stderr 优先）测 events.ts 的 `EXTERNAL_QUOTA`（含 already exceeded），不命中返回 `undefined` 交回 main.ts 原来的 TRANSIENT 逻辑，命中则走 `quotaStep(failures, max?)` 的「next = failures + 1、next > max 才 stop」步进（`SCHEDULE_QUOTA_FAIL_MAX` = 10，超过 10 轮才退出；步进抽成共用函数给预检的限流也计数，#488）；`quotaBackoffMs(failures, baseMs, capMs?)` 算限流退避的等待（基数 × 2^(n-1)、封顶 `QUOTA_BACKOFF_CAP_MS` = max(10 分钟, 基数)，#488）；单独放一个模块是因为 lifecycle.ts import 了 events.ts、反向 import 会成环 |
| `src/metrics.ts` | 指标文件导出（#374 子票 2，#395）：纯函数 `collectMetrics(root, now, extra?)` 只读本地——交付状态（`listCurrentDeliveries`）、`events.jsonl`（`readEvents`）、`merges.jsonl`、`usage.jsonl`（逐行自读，不用 models.ts 的 `readAllUsage`：它只读 cwd 且会把 sandcastle 拉进来）——算 `running` / `queued`（队列只有控制进程知道，经 `extra.queued` 传入）/ `merged24h` / `stuck` / `failuresByClass` / `avgTicketMs` / `tokensToday`，缺文件坏行按「没有」不抛（ADR 0009：派生视图）；`writeMetrics` 经 `writeJsonAtomic` 原子写 `metrics.json` 并写同内容的 `metrics.prom`（`promText` 纯函数：`sandpipe_` 前缀计数 gauge、按类别失败带 `class` 标签，给 node_exporter 的 textfile collector，不开端点），写失败只警告；`appendMerge` 往 `merges.jsonl` 追加一行（写法照 `appendEvent`）；`readMetricsSnapshot` 读不回返回 undefined（给 status 读队列）；main.ts 接线——plan 非 quiet 调用存 `lastQueued`，主循环每轮调度后（含空位全满不调度的一轮）`writeMetricsPass` 写一次，`finishMerge` 合并成功时 `appendMerge` |
| `src/lease.ts` | 控制进程租约（S10a，#278）：`run.lock` 改存 JSON 租约（pid / host / procStart / startedAt / heartbeatAt），`procStartTime` 读进程启动时间（Linux `/proc/<pid>/stat` 第 22 字段、macOS `ps -o lstart=`、取不到退回只看 pid），`readLease` 兼容旧格式纯 pid，`leaseValid` 判接管（pid 死或 PID 被复用才接管、他机租约不接管、心跳不参与），`refreshHeartbeat` / `release` 只动自己的锁；`lifecycle.ts` 的 `acquireRunLock` 调它，main.ts 起 30s 心跳并把 `resource` 写进交付状态 |
| `src/ops.ts` | 只读运维命令（S10b，#279）：`status` / `runs` / `inspect <交付 ID>`，不连 forge、不写任何文件，只读本地——run.lock 租约（`readLease` / `leaseValid`）、`deliveries/` 的当前状态（`listCurrentDeliveries`）与尝试历史（`listDeliveryHistory`）、`events.jsonl`（`readEvents`）和产物清单（`readManifest` / `verifyManifest`，只读不 prune）、`metrics.ts` 的指标快照（`readMetricsSnapshot` 喂 `collectMetrics`，#396）；`summarize` 是纯汇总（可注入 `LeaseDeps` / hostname / now，供测试），读不回的一律按「没有」、退出码 0（ADR 0009），inspect 找不到交付时提示并以退出码 1 结束；inspect 是例外（`s3ConfigOf` 也导出给 report.ts 共用，#338）——配了 `artifacts.s3` 时尽力读项目配置，本地目录或清单缺失先从 S3 镜像补下载（`src/artifact-mirror.ts` 的 `ensureLocal`）再校验，读不到配置就跳过（#328） |
| `src/gc.ts` | 本地清理命令（S10e，#282）：`sandpipe gc [--dry-run]` 清理本工具拥有、无有效运行租约、满足回收策略的本地资源，不连 forge、不改 GitHub 业务状态。`gcPlan(root, deps)` 纯读出五类候选（容器 / 产物 / 日志 / 交付历史 / 请求文件，各带类别、目标、原因）：容器用 `listOrphanContainers`（lifecycle.ts 拆出的 ps → inspect → `orphanContainers`）认所有权——无有效租约收本仓库全部、有有效租约（`summarize(...).lease.valid`，host 不是本机也算有效）只收已退出的，项目配置读不到、`customSandbox` 或 podman 列不出时打一行跳过；其余四类按 `LOG_MAX_AGE_DAYS` 的 mtime 线，产物和历史避开各票当前交付（不走 `prune()`：它不认当前交付、还会整删只剩普通文件的票目录），日志只看第一层 `*.log` / `errors.log.1`（不走 `pruneLogs`：轮转改名会让 dry-run 和真跑对不上），请求文件另认「对应交付已 ended 或被新交付取代」。`applyPlan` 按同一份计划删（容器 `podman rm -f`、文件 `rmSync(recursive, force)`），`--dry-run` 只打印计划、不删不写 |
| `src/promote.ts` | 集成分支上线命令（#586、ADR 0016，epic #581）：`sandpipe promote <分支>` 为集成分支对 `baseBranch` 开 PR——只开不合、不打任何放行标签，审核与合并由人（cli.ts 动态 import，不加载 main.ts）；三种错误按序判（分支就是 baseBranch、远端不存在、相对 baseBranch 没有新提交），git 查询失败也按不开处理（fail-closed）；票列表从提交信息抽 `#n` 候选（纯函数 `ticketRefs`），每个候选经 `findPr("sandcastle/issue-<n>", "merged")` + `viewPr().base === 分支` 核实（rebase 合并下 `(#n)` 只是约定），`promoteBody` 纯函数按 i18n 文案组装正文（票行 + 提交数，不写 `Closes #n`）；同一分支已有 open PR 且 base 是 baseBranch 时只 `editPrBody`，base 不一致或读不到报错不动它；票分支名模式在模块内自定义（不从 main.ts 导入） |
| `src/todo.ts` | 待办清单命令（#673、父票 #667 的通知系列）：`sandpipe todo [--scope …]` 只读列出等人处理的事——stuck、pr-open（带 PR 链接）、needs-triage、main-broken 的票，每项带链接、要做的动作和等了多久，超过 24 小时的排前并标出（cli.ts 动态 import，不加载 main.ts）；纯函数 `buildTodo` 按类生成清单（等待起点取 events.jsonl 里对应通知事件的 `at`——stuck 取 `notify: "stuck"`、pr-open 取 `leftForHuman`，没有事件退回票的 updatedAt；范围经 `listedInScope` 过滤，带仓库级标签的票豁免），`renderTodo` 渲染终端文本（中英，空清单给「没有等人处理的事」）；PR 号优先 `listOpenPrs` 一次拿全，没有该方法时逐张 `findPr`（取不到就不显示 PR）；范围照 run 解析（--scope / SANDCASTLE_SCOPE）但即使配了 `scope.required` 也不拒绝运行；`gatherTodoInput` 把收集逻辑抽成导出函数（todo 命令与 #700 的 digest 共用，forge 读失败抛错由调用方决定怎么处理）、`renderTodoMrkdwn` 渲染 webhook 消息用的清单（每项一行、超 24 小时整行加粗、裸 URL）；模块内自定义分支前缀和默认仓库级标签（不从 main.ts 导入） |
| `src/digest.ts` | 每日待办汇总（#700，#699 的 `notify.digestAt` 到点触发）：`maybeSendDigest` 在主循环每轮 `reloadModels` 之后、有空位的 if 之前被调（空位全满的轮也查到点），到点且当天未发时用 todo.ts 的 `gatherTodoInput` 收集、`buildTodo` 出清单发一条 digest 通知（件数在 reason 首行、清单在 action）；`digestDue` 纯函数判到点（零填充 HH:MM 字典序比较、`false` 永不发），「今天已发」记在 `.sandcastle/logs/digest.json`（`parseDigestState` / `readDigestState` / `writeDigestState`，读不回当没有）外加模块内存一份（写文件失败也不至于每轮重发）；清单空不发但记已发，gather 抛错只警告不记已发下一轮再试；无顶层副作用、不写 events.jsonl（digest 不属于某张票） |
| `src/delivery-index.ts` | 产物索引（S11a，#286）：`buildDeliveryIndex(root, issue?)` 把一张票散在本地的数据按「票 → 交付 → 尝试」归并成只读索引——交付状态（`readDeliveryState`，只记最近一次交付，旧的从产物目录树和事件找回来）、各次尝试的清单与 `verifyManifest` 结论、挂到尝试 / 票级 / orphanEvents 的失败事件（`readEvents`）、会话与门槛日志路径；不写任何文件（唯一例外：传了 `mirror` 参数时先补下载 S3 上有、本地缺的尝试，下载失败清掉新建的目录，#343）、不另建真相源（ADR 0009 / 0005），坏行跳过、非数字目录忽略、越出 root 的 manifestPath 不跟，给 `sandpipe report`（S11b）用——report 配了 `artifacts.s3` 时把 `s3Mirror` 传进来（#338） |
| `src/report.ts` | 静态报告（S11b，#287，父票 #214 的决定 1A）：`sandpipe report [<票号>]` 把 `buildDeliveryIndex` 的只读索引渲染成本地 HTML 报告，写到 `.sandcastle/logs/reports/<票号>.html`（不传票号写 `all.html`）——票 → 交付 → 尝试的阶段与结果（状态带 `targetBranch` 时状态行显示，#595）、清单校验结论、失败事件表（类别 / 原因 / 证据 / 退出码）、截图相对路径 `<img>` 引用（不拷贝文件）、`RESULT.md` 等产物和会话 / 门槛日志链接；数据文本先脱敏（#288 的已知凭据原值）再过 `escapeHtml`，`href` / `src` 只指向 root 内的相对路径（`insideRoot`），越界的只出转义文本；票号非数字退出码 1、没有任何数据只提示不写文件；配了 `artifacts.s3` 时尽力读项目配置、建索引前把 S3 上有本地缺的交付补下载回来再照常校验（读不到配置就跳过，#338）；渲染和写文件之间过 report-scan.ts 的凭据扫描，扫到原值拒绝写出（报位置和键名、退出码 1），没扫到在报告末尾附「凭据扫描结果」 |
| `src/report-scan.ts` | 报告的凭据扫描（S11c，#288，父票 #214 评论的决定 3A）：`knownSecrets` 汇集已知凭据原值（`credentialUniverse()` 的键 ∪ Claude 凭据键，加通知 webhook——键写死 `SANDPIPE_NOTIFY_WEBHOOK`，项目自定义 notify.env 键会漏；短于 8 字符跳过，同 redact.ts 阈值），`scanText` 报行 / 列 / 键名（列按 UTF-16 下标），`scanReport` 扫 HTML（原值与 escapeHtml 后的值各一遍、file 记 `<report>`、同一处去重）和被链接的文本文件（逐个读、读不了跳过不抛）；一切输出只有键名没有值 |
| `src/usage-report.ts` | 用量命令（#373 子票 2，#390）：`sandpipe usage [<票号>]` 只读把 `usage.jsonl` 的记录折算成按票、按本地日、按阶段的 token 汇总（`summarizeUsage`，口径同 budget 的 `recordTokens`——有 models 取各模型合计不重复相加、limited 也计）并渲染成终端表格（`renderUsage`）：每张票一行合计加各阶段一行、每天一行合计，配了 `spendLimit.ticketTokens` / `dayTokens` 时合计行写占比、没配写 —；不连 forge、不写任何文件（ADR 0009），项目配置的 spendLimit 尽力读（照 `s3ConfigOf` 动态 import profile.ts，读不到当没配）；票号非数字退出码 1、没有记录只提示退出码 0 |
| `src/limits-cmd.ts` | 限额命令（#634）：`sandpipe limits [clear [<档案>]]` 手动查看 / 清除 `.sandcastle/logs/limits.json` 的用量限额记录——无参列出每个档案的恢复时间（和记录时间）并给出清除命令，`clear <档案>` 清一条、`clear` 清全部（`clearLimits`），要清的档案没有记录时提示并退出码 1；不连 forge、不加载 main.ts（照 gc / ops 的路）。等限额的进程每轮（≤60 秒）重读这个文件（`sleepUntil` 的 recheck、`runWithProfile` 选档案前），clear 之后不用重启、一分钟内续跑 |
| `src/re-review.ts` | fix / rebase 之后的复审（#70、#71、#72）：要不要复审、只看 fix 提交或 rebase 变化的 diff 命令、复审结论解析、复审前后 HEAD 不同或取不到按不通过 |
| `src/review-context.ts` | review / re-review 会话的票上下文（#268 之三）：`reviewContext` 把票、评论、PR 意见和验收标准引用的票拼成注入 `{{TICKET_CONTEXT}}` 的 Markdown（评论按 `isTrustedAuthor` 过滤、外加 agent / 宿主机身份写的代拍板评论，读不到写「无」/「读取失败」，不抛错），`referencedIssues` 取验收标准一节里引用的票号；读取的包装在 `gatherTicketContext`（每次读取单独 try/catch，失败一行终端警告加一条 errors.log，本票正文失败立刻重试一次，#675），main.ts 的 `ticketContext` 只组装依赖 |
| `src/review-decided.ts` | review 代拍板的代发（#268 决定 1-a，#311）：`decidedBlocks` 取 review 输出里全部 `<decided>…</decided>` 块，`decidedComment` 拼成 `<!-- sandcastle:decided -->` 开头的评论正文（宿主机身份发时把开头标记之后所有 `<!--` 转义，挡住宿主机标记的匹配）；发送在 main.ts 的 `postDecided`（配 agentApp 用 `commentIssueAs` + agent token，否则宿主机 `commentIssue`，ADR 0010 的例外） |
| `src/waiting-main.ts` | main-broken 修好后的恢复（#86）：waiting-main 候选里没有被开着的 main-broken 票挡住的票号（复用 merge-flow 的 `mainBrokenBlocker`） |
| `src/preflight.ts` | 启动预检（#55）：用 TCP 探测 `gate.services` 声明的门槛依赖服务，`sandpipe run` 启动时和 doctor 共用；磁盘剩余空间（`diskProblems` / `containerStorePath`，#62 之一）；run 每轮的凭据、磁盘预检（`preflightProblems`，#62 之二），checkAccess 抛限流（`EXTERNAL_QUOTA`）时该条换限流文案并带 `quota` 标记（#488） |
| `templates/.sandcastle/` | 装到新项目的 PROJECT.md 模板、配置模板、Containerfile、models.json |
| `assets/ecs-exec-server.mjs` | ECS 任务里的执行服务（E1b，ADR 0015「执行通道」）：零依赖 Node 脚本当镜像 ENTRYPOINT，Bearer 令牌鉴权的 exec / 文件 / tar HTTP 服务，随 npm 包发布 |
| `claude/` | 上下文预算 hook、screenshot-checker 子代理、prep-ticket 和 fill-project-docs skill（后者附 NOTICE，改编自 mattpocock/skills，MIT） |
| `examples/duckdb_crm/` | 第一个接入方的完整配置 |
| `deploy/aws/` | ECS 沙箱的 CloudFormation 模板（ADR 0015：集群、ECR 镜像库、安全组、IAM、日志组，部署一次；随 npm 包发布、也作为 release 资产上传） |
| `docs/` | 用户手册（中英两份）；`docs/internal/` 是内部文档；`docs/agents/` 是给 agent skills 用的配置（issue tracker、triage 标签、领域文档） |

## 在项目里用

1. 在项目根目录 `npx tsx <本仓库>/src/cli.ts onboard`：
   - 探测语言、包管理、命令、托管平台、文档、测试、迁移、compose 里的服务、env 文件里指向本机服务的变量、提交信息的语言（提交少于 5 条时按文档的主要语言推断；onboard 给了 `--lang` 时它优先）（`src/detect.ts`，只读文件和 git）；
   - 生成 `.sandcastle/` 下的 `sandcastle.config.ts`（按 env 文件里指向本机的变量生成 isolation.env 初稿，没有时按 compose 服务猜）、`PROJECT.md` 草稿、`models.json`、`.env.example`、`.gitignore`、`Containerfile`，
     装 `.claude/hooks/sandcastle-context.mjs`（上下文预算）与 `screenshot-checker` 子代理，并在 `.claude/settings.json` 里登记 hook；`.sandcastle/` 下已存在的文件一律跳过，`.claude/` 下本工具的文件（`CLAUDE_FILES`）已存在且和模板不同时，显示 `git diff --no-index --stat`，问保留 / 覆盖 / 另存 `.new` / 看完整 diff，非交互时另存 `.new`（`src/claude-conflict.ts`，`sandpipe update` 同样处理）；
   - 让宿主机的 claude（默认 opus，`--model` 换，`--no-agent` 跳过）读代码把 `PROJECT.md` 写完整，只许改 PROJECT.md 和缺口清单 `.sandcastle/OPEN-QUESTIONS.md`（已存在的不动）；
     写完用 `parseOpenQuestions` 校验；笔记存进 `.sandcastle/logs/onboard.md`，`--verbose` 才打印全文（agent 的 stderr 同理）。
   - 早于缺口清单接入的项目跑 `onboard --questions-only`：提示词是 `prompts/onboard-questions.md`，agent 读现有 PROJECT.md 和代码，只许写缺口清单；
     不生成其他文件、不写 logs。清单已存在或没有 PROJECT.md 时打印提示后退出。
2. 看一遍 `PROJECT.md`（项目知识，给 agent 看）与 `sandcastle.config.ts`（怎么跑：测试隔离、门槛），填 `.sandcastle/.env`，镜像由下一步的 doctor --fix 建。
3. `npx tsx <本仓库>/src/cli.ts doctor`：逐项给出 ✓ / ⚠ / ✗ 和修法，有 ✗ 退出码为 1；`--fix` 把缺的标签建上、按 Containerfile 建好缺的镜像、重建过期的镜像（只有这两项会写东西）。
4. `npx tsx <本仓库>/src/cli.ts baseline`：在沙箱里对 `origin/main` 跑一次完整门槛，只报告、不开票。
5. 跑：`npx tsx <本仓库>/src/cli.ts`（`SANDCASTLE_ONLY=12,13` 只做这几张票）。onboard 生成的配置是 `autoMerge: false`、`maxParallel: 1`：
   全部通过的票也只留 PR。金丝雀票、真实小票都没问题后再放开，完整步骤见 [docs/onboarding-checklist.md](docs/onboarding-checklist.md)。

不想往项目里放 `PROJECT.md` / `sandcastle.config.ts`（试用、配置放别处）时，设 `SANDCASTLE_PROJECT_DIR=<配置目录>`，例如 `SANDCASTLE_PROJECT_DIR=<本仓库>/examples/duckdb_crm`。`models.json`、`.env`、`logs/` 仍在项目的 `.sandcastle/` 里。

## 提示词怎么拼出来

`prompts/*.md` 是通用模板，不写任何项目的路径或命令。启动时：

- `{{P_…}}` 换成 `.sandcastle/PROJECT.md` 对应章节（章节表见 `src/project-doc.ts` 的 `SECTIONS`，各节进哪个阶段见 PROJECT.md 模板的注释）；
- `{{DOC_…}}` 换成共享片段（`decisions`、`coding-standards`、`ticket-sizing`），`{{L_…}}` 换成标签名，`{{FORGE}}` 换成平台的命令清单（`Forge.agentGuide()`）；
- `{{IF_BROWSER}}…{{ELSE_BROWSER}}…{{END_BROWSER}}` 按 PROJECT.md 有没有「浏览器验收」取一边；
- 其余 `{{TASK_ID}}`、`{{BRANCH}}` 等留给 sandcastle 在每次运行时替换。

项目要整份换掉某个模板时，放一份 `.sandcastle/prompts/<name>.md`。

## 开发

```bash
npm install
npm run typecheck
npm test
npm run build      # esbuild 打包、压缩到 dist/（npm pack 前自动跑）
```

开发时可以不打包，直接 `npx tsx <本仓库>/src/cli.ts <命令>`。

隔离探针（`test/probes/`）默认跳过、不调 podman，在装了 Podman 的机器上用 `SANDPIPE_PROBES=1 npx vitest run test/probes` 实跑（前置条件和步骤见 `docs/internal/e2e-plan.md`「P. 隔离探针」）。

## 发版

1. 改 `package.json` 的 `version`，在 `CHANGELOG.md` 加一节 `## <版本>`。
2. 提交，`git tag v<版本> && git push --tags`。
3. `.github/workflows/release.yml` 跑类型检查和测试，`npm pack` 后把 `sandpipe.tgz` 发到公开仓库 `package.json` 的 `sandcastle.releases`。
4. 自举（ADR 0004）：先别升级本机的运行版本。用新版（`npx sandpipe@<版本>`）在本仓库跑一张试点票，确认流水线本身没坏，再把本机命令（`pnpm dlx sandpipe@<版本>`，或它的 alias）里的版本号改过去，并在本仓库跑 `sandpipe update`，同步 `.claude/` 里的副本，提交推送。

发版前必须重跑的整体验收子集（`docs/internal/e2e-plan.md` 的对应小节，维护者跑出来记进该文件）：

- 「H. 升级」：装着旧版本时 doctor 提示新版本；`sandpipe upgrade` 升级、`sandpipe update` 补上新文件后 doctor 全绿。
- 「L. 意外退出的兜底与长时间运行」的 L1–L4：implement / 门槛 / 等 CI 中途 kill 主进程，重启后分别续做、重跑门槛、接着等原 PR，不重复开工、不合并没过门槛的改动；podman 不可用时提示明确、票不坏。
- 「O. 强制中断点的恢复验证」：`SANDCASTLE_CRASH_AT` 的四个点各崩一次，重启后都续用同一交付。
- 回滚一个版本后旧状态能被读：把服务里的版本改回上一个再启动（`docs/config.md`「迁移与回滚」第 5 条），`npx vitest run test/state-compat.test.ts` 全绿。

公开的只有安装包（压缩过的 JS、提示词、模板、`docs/config`、`docs/onboarding-checklist`、`docs/security`、`docs/ecs-sandbox`、`docs/team-guide` 的中英两份、`deploy/aws/ecs-sandbox.yaml`），见 `package.json` 的 `files`。
`examples/`、其余 `docs/`、测试和源码都不发布。往这些发布的文件里写东西时，不要写进具体项目（比如 duckdb_crm）的内部信息。

一次性准备：
- 建公开仓库（`sandcastle.releases`），里面只放 README。
- 建 fine-grained token：只给这个公开仓库 Contents 读写权限；在私有仓库加成 secret `RELEASES_TOKEN`。

## 现状

- 第 1、2 步已完成：抽出 Forge 与 ProjectProfile，duckdb_crm 的项目差异全在 `examples/duckdb_crm/sandcastle.config.ts`。
- 第 4 步已完成：提示词通用化，项目知识收进 `PROJECT.md`（duckdb_crm 的见 `examples/duckdb_crm/PROJECT.md`）。
- `docs/internal/` 里的 sandcastle.md 等仍是 duckdb_crm 的写法，不发布。
- 第 9 步已完成：打包（esbuild）、发版流程、`update` / `upgrade`、prep-ticket skill 通用化并由 onboard 安装。
- 第 6、7、8 步已完成：`onboard`、`doctor`、接入检查清单（`baseline` 命令与 `autoMerge` 开关）。
- GitLab Forge 已实现（`src/forges/gitlab.ts`，`onboard` 在 GitLab 远端直接生成可用配置：`forge: gitlabForge()`、Containerfile 装 `glab`、`.env.example` 写 `GITLAB_TOKEN` 的说明）；真实 GitLab 项目上的端到端验证留给发版后手动跑。
