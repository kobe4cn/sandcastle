# sandpipe

中文 | [English](README.md)

把 GitHub / GitLab 的 issue 无人值守地做成 PR（GitLab 上是 MR）、过测试后合并的流水线，基于 [`@ai-hero/sandcastle`](https://github.com/mattpocock/sandcastle)。

流水线按顺序做这些事：

1. 拆议题，写实现指引；
2. 按依赖和改动的文件排期；
3. 在沙箱（本机 podman、AWS ECS Fargate 或托管 Daytona）里让 Claude Code 实现，由另一个会话审查，必要时打回重改；
4. 跑你定义的测试门槛；
5. 全部通过就合并，否则留 PR 给人看。

## 需要

- Node ≥ 22.18
- GitHub 用已登录的 `gh`（`gh auth login`）；GitLab 用已登录的 `glab`（`glab auth login`，自建实例加 `--hostname`）。`GITLAB_TOKEN` 环境变量会盖过钥匙串里的 glab 凭据
- 沙箱三选一：
  - 本机 podman（默认，macOS 上还要 `podman machine start`）。Podman 沙箱不支持 Docker：建镜像、资源限额、网络策略、清理都直接调 podman。podman 可以和 Docker 装在同一台机器上，互不影响
  - AWS ECS Fargate，在自己的 AWS 账号里每个议题一个任务：宿主机仍要 podman 或 docker 来构建镜像（先找 podman，没有用 docker），控制进程跑在与任务同一 VPC 的 EC2 上、挂实例角色，还要装好 `@aws-sdk/*` 可选依赖——见 [docs/ecs-sandbox.zh-CN.md](docs/ecs-sandbox.zh-CN.md#前置条件)
  - 托管 Daytona，每个议题一个沙箱：`@daytona/sdk`（0.x）要和 sandpipe 装在一起——`pnpm dlx --package sandpipe --package @daytona/sdk@^0.234 sandpipe run`，或 `pnpm add -D sandpipe @daytona/sdk@^0.234` 后 `pnpm exec sandpipe`。密钥只放在宿主机（`DAYTONA_API_KEY` 或 `~/.config/sandpipe/daytona.env`），不进 `.sandcastle/.env`。没有 CPU / 内存限额，`runPolicy` 设成 `mode: "enforce"` 时会拒绝启动，也不支持测试服务（`isolation.services`）——见 [docs/config.zh-CN.md](docs/config.zh-CN.md#可选) 和 [已知限制](docs/config.zh-CN.md#已知限制)
- 本机装好 Claude Code（`claude` 命令）：`sandpipe onboard` 在本机用它写 PROJECT.md，`claude setup-token` 也来自它
- 沙箱用的 Claude Code 凭据：订阅用户可用 `claude setup-token` 生成
- 给 agent 一个单独的平台身份：另一个 GitHub 账号（机器人），把它的 token 填进 `GH_TOKEN`；或者建一个 GitHub App（`agentApp`）；GitLab 上用另一个 GitLab 账号的 token 填 `GITLAB_TOKEN`，并把 `agentLogin` 设成它的登录名（见 [docs/config.zh-CN.md](docs/config.zh-CN.md)）。`GH_TOKEN` 的类型有讲究：仓库在你的个人账号下、机器人只是协作者时，fine-grained token 选不到这个仓库，这时要用 classic token（`repo` 范围）；仓库在组织下才可以用 fine-grained。GitHub 上用第二个账号当机器人时，还要在 `sandcastle.config.ts` 里把 `agentLogin` 设成它的登录名（见 [docs/config.zh-CN.md](docs/config.zh-CN.md)）；不设 doctor 会警告。用你自己的 token 也能跑，但 `sandpipe doctor` 的身份检查会失败：评论标记和 `sandcastle:trusted` 标签就分不清是你还是 agent

## 前提

Sandcastle 的产出质量取决于你的意图有多少写了下来。不用事先备齐：缺的部分 onboard 会带你补。它把找到的缺口写进缺口清单（早于清单接入的项目用 `onboard --questions-only` 补一份），你再用 `/fill-project-docs` 逐条回答。

项目知识分三类：

| 类别 | 能否从代码推出 | 由谁补 | 例子 |
|---|---|---|---|
| 事实 | 能 | onboard 的 agent 写进 PROJECT.md | 目录结构、命令、测试框架、测试依赖的服务 |
| 规范 | 部分能 | agent 起草，人确认 | 代码风格、测试写法、提交约定 |
| 意图 | 不能 | 人在 `/fill-project-docs` 里回答 | 业务规则、领域术语、红线、设计原因 |

只涉及事实的议题（修 bug、照已有的样子加字段）没有这些文档也能做。需要的意图没写下来的议题会停下来，等人补上。

## 安装

```bash
npm i -g sandpipe
# 或
pnpm add -g sandpipe   # 第一次用 pnpm 装全局包：先跑 `pnpm setup` 再重开终端，把它的全局 bin 目录加进 PATH
```

Linux 上用发行版自带的 node 时，全局安装目录归 root，`npm i -g` 会报 `EACCES` 权限错误：可以 `npm config set prefix ~/.npm-global` 并把 `~/.npm-global/bin` 加进 `PATH`，或改用 nvm / fnm 装 node（它们自己管理全局目录），实在不行用 `sudo npm i -g`。

也可以直接装 GitHub Release 上的包：`npm i -g https://github.com/kobe4cn/sandcastle-releases/releases/latest/download/sandpipe.tgz`。

以后升级：`sandpipe upgrade`，然后在各项目里跑 `sandpipe update`。

升级之间能依赖什么已经写下来了：配置和 `.sandcastle/` 状态文件的[兼容和升级策略](docs/config.zh-CN.md#兼容和升级策略)，以及当前版本的[已知限制](docs/config.zh-CN.md#已知限制)。

## 接入一个项目

在项目根目录：

```bash
sandpipe onboard          # 探测项目，生成 .sandcastle/，让 claude 读代码写好 PROJECT.md
cp .sandcastle/.env.example .sandcastle/.env    # 填 token（GH_TOKEN 填 agent 账号的，见「需要」）
git add .sandcastle .claude .gitignore && git commit -m "接入 sandpipe" && git push   # 沙箱从 origin/main 开分支
sandpipe doctor --fix     # 逐项检查，顺带建好标签和镜像（第一次建镜像要几分钟）
sandpipe baseline         # 在沙箱里对 main 跑一次完整门槛
```

这里涉及两套凭据，互不相干：`sandpipe onboard` 补全 `.sandcastle/PROJECT.md` 时在本机跑 `claude -p`，用的是你本机 Claude Code 的登录；流水线在沙箱里只用 `.sandcastle/.env` 里的 `CLAUDE_CODE_OAUTH_TOKEN`（`claude setup-token` 生成）或 `ANTHROPIC_API_KEY`。所以本机登录过期的提醒不影响流水线。

然后给 issue 打上 `Sandcastle` 标签，运行（设了 `SANDCASTLE_ONLY` 时，指定的议题全部到了人手里才退出——等人合并（逐张写明 PR 号）、stuck 或已关闭；还能自己往下走的议题，比如等 CI、等 blocker，会让运行继续等）：

```bash
SANDCASTLE_ONLY=12 sandpipe    # 只做 #12；不设就处理全部带标签的议题
```

环境变量只是起始范围：每轮都会重读 `.sandcastle/only.txt`（逗号或换行分隔，`#` 开头的行是注释），文件存在时以它为准，改范围不用重启。文件写坏、解析不出议题时暂停领新议题，等改好再继续，不会退回不限范围。细节见[可选配置](docs/config.zh-CN.md#可选)里 `pollIntervalMs` / `maxIdlePolls` 一行。

被选议题拆出的子议题自动算进指定范围（prep 写进父议题 `## Split into` 清单的议题，孙议题也算；正文 `## Parent` 指向名单里某个议题的子议题也算），大议题被 prep 拆分后不用重启、接着往下做；子议题自己没有里程碑时补上父议题的。被选议题拆分后，退出判定看这些子议题，不再看一直开着的父议题。

一个议题要满足什么条件才进流水线、怎么只做某几个、多人怎么各做各的，见 [团队使用指南](docs/team-guide.zh-CN.md)。

新项目默认只开 PR、不自动合并（`autoMerge: false`），一次只做一个议题，沙箱以限制模式运行、挂载和网络默认收紧（见下一节）。按 [docs/onboarding-checklist.zh-CN.md](docs/onboarding-checklist.zh-CN.md) 走完金丝雀议题、真实小议题，确认没问题后再放开。

自动合并要门槛和 PR 上的检查都通过。CI 覆盖了门槛没覆盖的东西时，可以考虑把它们加进 `gate.script`；CI 不可靠时设 `mergeRequires: { checks: "none" }`（见 [docs/config.zh-CN.md](docs/config.zh-CN.md)）。

## 沙箱运行策略

`sandcastle.config.ts` 里的 `runPolicy` 管沙箱能做什么，各项都可选，字段说明见 [docs/config.zh-CN.md](docs/config.zh-CN.md)：

- **资源**：`cpus` / `memoryMb` / `pids` 限额，超限只杀这条命令，同机其他议题不受影响。
- **时长**：`commandS` / `stageS` / `ticketS` 分别限单条命令、单个阶段、单个议题，按墙钟算，超时可靠取消、残留进程连容器一起停掉。
- **挂载**：`mounts.mode: "minimal"` 让宿主 `.git` 只读（只放开提交要写的部分），prep 看不到 `.env`。
- **网络**：`network.mode: "internal"` 让容器只经出口代理访问白名单域名（模型 API、forge、常见包仓库）。
- **凭据**：`credentials.allow` 按阶段给键，凭据经 stdin 注入、不上命令行；日志、通知、forge 评论统一脱敏。

`mode: "compat"`（不配时的默认）从不拦截；`mode: "enforce"` 下配了当前沙箱 provider 不支持或未验证的项就拒绝启动。新 onboard 的项目默认 `enforce`，挂载 `minimal`、网络 `internal`（要从宿主机 `.env` 读服务地址的项目网络留 `default`，配置里带注释说明怎么改），且门槛拿不到 forge token 和 `.env` 里的其他键（`credentials.allow.gate: []`），测试要用的键自己加进清单。`sandpipe doctor` 逐项列出生效值和状态。

ECS Fargate 沙箱下 `pids` 限额不支持，内存 / CPU 由任务的 Fargate 规格限制（配置要与任务定义对得上才算生效），`network.mode: "internal"` 让任务走私有子网、经控制进程宿主机上的白名单代理出站——见 [docs/ecs-sandbox.zh-CN.md](docs/ecs-sandbox.zh-CN.md#项目配置)。

想正常停下，按一次 Ctrl-C 或发一个 SIGTERM：先停领新议题、等在跑的会话结束再退出（最多等 `SANDPIPE_STOP_TIMEOUT` 秒，默认 600），再发一次信号立即退出（见[进程守护](docs/config.zh-CN.md#进程守护)）。流水线中途退出（崩溃、强制停止、重启机器）后再跑会接着做：以 issue 上的交付标记为准，已开的 PR 复用不重开，评审过、提交没变的直接进门槛，提交变了就重新评审。

## PR 验收

除了把议题做成 PR，sandpipe 也能验收**别人开的 PR**（ADR 0017，默认关闭）。在 `sandcastle.config.ts` 里设 `prAcceptance: { enabled: true }` 后，每轮调度顺带验收本仓库分支上可信作者开的 PR：

1. 把 PR 合进最新 base 后跑完整门槛，再起一个只读会话写验收报告；
2. PR 改到前端页面、且 PROJECT.md 有「浏览器验收」节时，加跑浏览器验收，截图进报告；
3. 结论发到 PR 上：打回时发 Request changes（截图另发一条评论），留给人时写明原因；
4. 和 base 冲突时补救一次：在沙箱里解冲突、复审，通过后普通 push（不 force），补救会话的 `.git` 一律只读挂载；
5. 设了 `autoMerge: true` 时，依据齐全、全部检查通过的 PR 会自动合并，受保护路径、`humanMerge`、`main-broken` 这些合并闸门照常生效。

草稿和带 `sandcastle:no-accept` 标签的 PR 会跳过。各项字段见 [docs/config.zh-CN.md](docs/config.zh-CN.md) 的 `prAcceptance` 一行。

## 控制台

`sandpipe ui` 起一个只监听 127.0.0.1 的本机控制台，用来看流水线、做操作。下面的截图用的是内置演示数据。

**总览**：「需要你处理」收件箱按级别和等待时长排序，每行一个下一步按钮；另有运行状态、队列、用量与限额；队列快照过期时标出已结束 / 可能已关闭的行。

![总览](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/overview.zh.png)

**议题详情**：每个阶段的每次尝试排在一条时间线上（失败的用红色斜纹，被中断的段标为已中断），附日志和管理操作。

![议题详情](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/issue.zh.png)

**依赖图**：阻塞关系和父子关系的 SVG 图，有环时用琥珀色虚线框标出。

![依赖图](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/deps.zh.png)

**看板**：按状态分成待开工 / 在做 / 卡住 / 待审 / 已合并（近 24 小时）五列，只读；顶部四个数字加并发位置条（忙碌位置可展开看最新日志的末 5 行，内容经服务端脱敏）；页顶规则卡一句一条列出当前生效的放行规则（受保护路径、human-merge 标签、浏览器验收、并发数、一票一 PR，只读）；待审卡带 CI 徽标、+/− 行数和 PR 外链；卡片换列带滑动动效（刚合并亮一圈绿光、刚卡住抖一下加红光）、顶部数字滚动到新值（`prefers-reduced-motion` 下全部瞬时）；窄屏下五列改为纵向堆叠。

**趋势**：7 / 30 / 90 天的合并 PR 数、中位周期、首次过门槛率、需人工介入的议题数（环比箭头跟数值涨跌，颜色表示变好还是变差），每日合并 PR 与异常事件的折线，以及按周的失败原因；等人审、按规定等人合并的不计入失败与人工介入。

![趋势](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/trends.zh.png)

**工厂**：工厂总览页，把本机登记的多个 sandpipe 项目放在一起看：每个项目的控制器在不在跑、在做几件、今日合并、待审与卡住、30 天回滚率，顶部有合计。项目自己的控制台在跑时，卡上有一个**「打开控制台」**链接，在新标签页打开它（地址里没有 token：用那个控制台终端打印的带 token 链接登录）；没在跑或记录过期时，卡上只显示启动命令 `cd <路径> && sandpipe ui`。

**运行环境**：执行槽位——每个槽位在跑什么（议题、阶段、已跑时长、最近一次门槛结果）、空槽为什么空（控制器离线 / 限额 / 有票在等 / 没有可开工的票）——再加沙箱与共享服务容器（带遗留容器 / worktree 提醒），以及一张 CI 卡片：GitHub 列每条开着的 PR 的排队 / 运行中 / 失败 / 通过计数和最早排队检查的等待时长（排队超过 10 分钟的行标黄，提示可能是 Actions 并发或额度满了），GitLab 列每台 Runner 的类型、在线 / 暂停与是否带 sandpipe 标签，另给排队 job 数（满一页写「至少 100」），`mergeRequires.checks: "none"` 只写一句「本项目合并不等 CI」；卡片进页面才加载，「刷新」按钮重拉。

![运行环境](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/infra.zh.png)

## 安全

上面的沙箱运行策略只是安全模型的一层。模型里写清了保护什么（凭据、宿主机仓库的写权限、其他议题的代码和数据库）、假设哪些攻击者（恶意议题内容、被注入的依赖、被诱导的 agent）、每条边界靠什么机制和配置项保证、现在怎么验证——同样重要的是明确**不**承诺什么：Podman 沙箱下所有议题共用同一个宿主内核和运行用户，强多租户、容器逃逸、内核漏洞、侧信道都不在范围内；ECS Fargate 沙箱则每个议题一个任务、独立内核，边界见安全模型的 [「ECS 沙箱」一节](docs/security.zh-CN.md#ecs-沙箱)，手册在 [docs/ecs-sandbox.zh-CN.md](docs/ecs-sandbox.zh-CN.md)。见 [docs/security.zh-CN.md](docs/security.zh-CN.md)。

## 多人协作：集成分支

多人怎么分工、最后谁合进 `main`，见 [团队使用指南](docs/team-guide.zh-CN.md)。不是每个议题都直接合进 `main`：一批改动可以先聚在一个集成分支上一起验证，要上线时再由人对 `baseBranch` 开 PR、审核后合并。流程简述：

1. 给议题指目标分支——在议题上打 `branch:<分支名>` 标签，或在配置里写 `branches` 规则（按处理人或标签匹配，见 [config 的「目标分支」](docs/config.zh-CN.md#目标分支)）；
2. `sandpipe run` 照常跑：工作分支从目标分支切出、PR 以它为 base 开出，过评审和门槛后 Sandcastle 自动合并进集成分支并关议题留言（集成分支永远不自动合进 `baseBranch`）；
3. 要上线时在项目根目录跑 `sandpipe promote <分支>`：为集成分支对 `baseBranch` 开一个 PR——正文列出这个分支上合进来的议题（议题号、标题、各自的 PR）和相对 `baseBranch` 的提交数，**只开不合并**，也不打任何放行标签；同一分支已有 open PR 时只更新正文不重开；分支不存在、相对 `baseBranch` 没有新提交、分支就是 `baseBranch` 时报错；
4. 人审核这个 PR 后手动合并。

## 生成的文件

| 文件 | 作用 |
|---|---|
| `.sandcastle/PROJECT.md` | 给 agent 看的项目知识：概况、命令、测试、规范、红线、冲突处理、提交约定 |
| `.sandcastle/sandcastle.config.ts` | 怎么跑：装依赖、测试隔离、合并门槛。字段说明见 [docs/config.zh-CN.md](docs/config.zh-CN.md) |
| `.sandcastle/models.json` | 各阶段（prep / implement / review …）用哪个模型 |
| `.sandcastle/.env` | token，不提交 |
| `.sandcastle/Containerfile` | 沙箱镜像 |
| `.sandcastle/logs/` | 运行时生成、不提交：会话和门槛日志（`.log` 14 天未动就删）、`usage.jsonl` 用量、`events.jsonl` 失败事件（阶段、类别、脱敏证据），以及 `sandpipe report` 写的 `reports/` HTML 报告 |
| `.sandcastle/artifacts/` | 运行时生成、不提交：浏览器验收截图和带 sha256 的清单，14 天后清理 |
| `.claude/` | 上下文预算与收尾 Stop hook（会话结束时后台任务没取回结果就拦下）、截图查看子代理、`/prep-ticket` 和 `/fill-project-docs` skill |

## 命令

| 命令 | 作用 |
|---|---|
| `sandpipe [run]` | 跑流水线 |
| `sandpipe onboard [--no-agent] [--model <名>] [--lang zh\|en] [--verbose]` | 接入新项目，`.sandcastle/` 下已有的文件不覆盖；`.claude/` 下本工具的文件和模板不同时显示差异，问保留、覆盖还是另存为 `.new`（非交互时另存 `.new`）；输出按探测 / 文件 / agent / 校验收成阶段摘要、另有语言一行，agent 的笔记存进 `.sandcastle/logs/onboard.md`，`--verbose` 打印完整明细和 agent 的 stderr 与笔记全文 |
| `sandpipe onboard --questions-only [--model <名>] [--lang zh\|en] [--verbose]` | 只生成缺口清单 `.sandcastle/OPEN-QUESTIONS.md`，给早于清单接入的项目；不动其他文件；agent 的 stderr 与笔记全文只在 `--verbose` 打 |
| `sandpipe doctor [--fix]` | 跑之前的检查；有 ✗ 时退出码为 1 |
| `sandpipe status [--json]` | 只读本地汇总（不连平台、不写文件）：控制进程租约（有没有有效的控制进程、pid、host——本机还是其他机器——最后心跳）、每个议题当前的交付 / 尝试 / 阶段 / 结果，另有一段全局视图（在跑的议题、遗留（控制器已重启）——owner 记着旧控制器的在跑交付单独一行，既不算在跑也不进排队——排队——注明「截至 <指标快照时刻>」，没有快照写「不知道」——最近 24 小时的合并数 / stuck 数 / 按类别失败分布 / 平均交付耗时、当天 token，以及 forge API 额度——取自快照的 core / graphql / search 剩余与最早重置时间；任一项低于 10% 时运行中打一行 ⚠，并放慢空转轮询直到恢复）；`--json` 改为输出一个 JSON 对象（`collectMetrics` 的字段加 `lease` / `otherHost` / `snapshotAt`，缺的值写 null、`stale` 没有遗留时写空数组、键一直在） |
| `sandpipe runs` | 只读按时间列出交付和各次尝试（含已结束的），每行带最后一条失败事件的类别 |
| `sandpipe inspect <交付 ID>` | 只读看一个交付：各次尝试（含当时的环境指纹）、失败事件、产物清单校验、日志位置和下一步可执行的 cancel / retry / resume（配了 `artifacts.s3` 时本地缺失的产物先从 S3 镜像补下载，读不到项目配置就跳过）；ID 没有本地记录时退出码为 1 |
| `sandpipe preview <议题号> [--ttl <分钟>] [--close]` | 打开这个议题正在跑的沙箱里的应用：只在本机 127.0.0.1 的随机端口可访问，链接带一次性 token（只显示一次），到期自动失效，沙箱关闭时一起关；`--close` 提前撤销。要配 `preview`，访问记录用 `podman logs` 看 |
| `sandpipe report [<议题号>]` | 只读：把本地产物索引渲染成一份静态 HTML 报告写到 `.sandcastle/logs/reports/`（`<议题号>.html`，不传议题号写 `all.html`）——各次交付与尝试的阶段、结果和清单校验结论（配了 `artifacts.s3` 时本地缺失的交付先从 S3 镜像补下载，读不到项目配置就跳过），失败事件（类别、原因、证据、退出码），相对路径引用的截图、`RESULT.md` 等报告文件和会话 / 门槛日志链接；结束时打印报告路径（议题号非数字退出码 1，没有数据只提示、退出码 0） |
| `sandpipe usage [<议题号>]` | 只读列出 token 用量（不连平台、不写文件，数据只从 `.sandcastle/logs/usage.jsonl` 读，口径与花费上限一致）：每个议题一行合计、下面每个有记录的阶段（prep / implement / review / revise / fix / rebase / re-review / accept）一行——implement 拆「首次 / 续接」两行（带 `handoff: true` 的记录算续接），各带 warmup 中位数（会话里第一次 Edit / Write / MultiEdit 调用或第一次判定为写文件的 Bash 那一刻的上下文，写到临时目录（/tmp、$TMPDIR、/var/tmp、/dev）的日志不算，没有写 `-`），该阶段累计的 Stop hook 拦截（`stopBlocked`，Stop hook 反馈条数）>0 时行尾标「Stop 拦截 N 次」，0 不写、老记录按 0——再按本地日期每天一行合计；配了 `spendLimit.ticketTokens` / `dayTokens` 时合计行写占对应上限的比例，没配写 `—`；有任何记录带预估时表格后另起「预估 vs 实际」一段（拆议题校准）：每个带预估的议题一行（验收标准条数 / Change 行数 / 预估行数对照 implement 会话数（只数非撞限额记录）/ 最大上下文峰值 / 预算收尾次数，会话 > 1 或被预算收尾过标 `← 超预算`），再列超预算最多的前 5 个议题类型（只算 code 议题；按验收标准条数 / Change 行数 / 行数桶 ≤200 / ≤400 / ≤800 / >800 / 未知与是否兜底分组，各给议题数、超预算议题数与占比），verify 议题单独一组（议题数、超预算议题数与占比、checks 范围）；带议题号只列这个议题的各阶段和各天，新段落只有它的行、不出议题类型汇总（议题号非数字退出码 1，没有记录只提示、退出码 0） |
| `sandpipe limits [clear [<档案>]]` | 查看 / 清除用量限额记录（`.sandcastle/logs/limits.json`，只读 / 改这一个文件，不连平台）：无参列出每个档案的恢复时间和记录时间（旧版本写的纯数字记录也认），每行带清除命令；`clear <档案>` 清一条、`clear` 清全部——正在等限额的控制进程每轮（≤60 秒）重读这个文件，清掉后一分钟内续跑、不用重启 |
| `sandpipe runner setup [--yes] [--reregister]` | 只对 GitLab 项目可用（其他平台退出码 1）：在跑控制进程的机器上围绕 Podman 起常驻 `gitlab-runner` 容器（命名卷持久化配置、Podman socket 挂成 /var/run/docker.sock、`--security-opt label=disable`、不开 privileged；同名容器已存在就复用），用 glab 建项目级 Runner（`POST user/runners`、标签 `sandpipe`），令牌经 podman exec 的 env 参数非交互注册（不进 argv；docker executor 指向 Podman socket），随后容器内 `chmod 600` config.toml 并读回核对、跑 `gitlab-runner verify`、轮询 API 确认 Runner 在线；socket 路径按平台解析——macOS 在 podman machine 虚拟机里（`podman machine inspect` 必须 running，rootful / rootless 决定挂哪个路径），Linux `systemctl --user enable --now podman.socket` 并开 linger（这两步在确认之后才做）；执行前列出将做的事并确认（非 TTY 没给 `--yes` 拒绝执行），已装且在线时只报状态（幂等）；复用本地注册记录前先按 `gitlab-runner verify` 输出核实 GitLab 侧还在，已失效报错并可用 `--reregister` 清掉旧注册重新建；令牌拿到就登记进脱敏、绝不打印。注意：容器挂载 Podman socket，等于交出该用户 Podman 的全部权限 |
| `sandpipe ui [--port <端口>]` | 起本机控制台（ADR 0018），只监听 127.0.0.1 的网页：显示控制进程在线 / 离线 / 在其他机器，以及按档案、阶段汇总的 token 用量（今天和最近 7 天）和撞了的限额及恢复时间，SSE 每 2 秒刷新；「待办」面板列出等人处理的事（每 2 分钟从平台拉一次并缓存，页面标出拉取时间）；「队列」面板列出每个候选议题的状态和没开工的原因（读控制进程每轮调度后写的队列快照，缺失、损坏或超过 15 分钟没更新会在页面写明，不报错）；页面上还能直接操作——取消 / 重试 / 恢复在跑的交付、清除限额记录，判定和请求文件与 CLI 共用（文件里多带 `source: "console"`），每次 POST 过三道门（cookie、控制台自己的 Origin、每次操作现取的一次性 nonce），任一不过回 403 且不写任何文件，每次操作（含被拒的）都记进 `.sandcastle/logs/console-actions.jsonl`；打开打印出来的链接（带 token，换成 cookie 后进程存活期间一直有效），Ctrl-C 退出1.9 起控制台有七个页面——总览（「需要你处理」收件箱，按级别和等待时长排序，每行一个下一步按钮）、议题（每个议题的时间线和日志）、依赖图（阻塞关系的 SVG 图）、看板（按状态分的只读五列：待开工 / 在做 / 卡住 / 待审 / 已合并——已合并只取近 24 小时；待审卡带 CI 徽标、+/− 行数与 PR 外链）、趋势（7 / 30 / 90 天的首次过门槛率、交付周期、失败原因）、运行环境（执行槽位：每个槽位在跑什么、空槽为什么空；沙箱与共享服务容器，带遗留容器 / worktree 提醒；CI 卡片——GitHub 每条开着的 PR 的检查汇总与排队等待（超 10 分钟标黄）或 GitLab 的 Runner 与排队 job）、设置——另有 ⌘K 命令面板、深浅主题，放行 PR、暂停议题这类管理操作都要确认；总览页还能一句话派活——写一句要做什么、预览确认后即建议题并追加进指定范围（只本机监听时默认启用，远程监听要项目配置 `console.dispatchOnRemote: true`；#1327）；议题与日志里的不可信文本先净化、脱敏再显示（ADR 0020）。 |
| `sandpipe projects add <路径> [--name <显示名>] \| remove <路径> \| list` | 维护本机项目登记文件 `~/.config/sandpipe/projects.json`（设了 `XDG_CONFIG_HOME` 就在那下面）——工厂总览的数据源：`add` 先把路径展开成真实路径（绝对路径，符号链接解析掉）再登记，同一个目录经符号链接、或 macOS 上 `/var` 与 `/private/var` 两种写法只算一条；要求目录存在且是 sandpipe 项目（有 `.sandcastle/sandcastle.config.ts`），路径不存在、不是项目目录、重复登记都报错；`remove` 按同一口径移除；`list` 列出显示名与路径，目录已不存在的标出；登记文件损坏或结构不对时报错（退出码 1），不覆盖原文件 |
| `sandpipe cancel <交付 ID>` | 停一个在跑交付的当前尝试，证据全保留（分支、产物、日志、交付状态；worktree 有未提交改动才留）；幂等——已取消 / 已结束的交付、重复 cancel 只提示（退出码 0），没有控制进程在跑时也只说明（退出码 0）；交付不存在退出码 1 |
| `sandpipe retry <交付 ID>` | 同一交付再开一次新尝试，旧尝试的记录保留（历史文件不覆盖，`runs` 两次都能看到）：写一个 retry 请求文件，由控制进程（正在跑的，或下一次 run）消费后从头重跑——不写平台、不改标签；正在跑的先 cancel（退出码 1），已结束 / 不是当前交付的退出码 1，重复请求只提示（退出码 0） |
| `sandpipe resume <交付 ID>` | 恢复这个交付，按现有恢复路径继续、尝试号不变：先验证本地状态——是这个议题的当前交付、没结束、在允许恢复的检查点（implement / review / gate / pr）、没在跑——通过才写 resume 请求文件；验证不过退出码 1 并说明原因，重复请求只提示（退出码 0） |
| `sandpipe gc [--dry-run]` | 清理本工具拥有的过期本地资源（不连平台）：本仓库的 sandcastle 容器（无有效运行租约全收、有有效租约只收已退出的）和服务容器（已过 `sandpipe.expires` 全收，别的属主的只在本仓库无有效租约时收），加上超过 14 天的产物、第一层日志、交付历史和请求文件——当前交付的文件、别的仓库的容器和名字不匹配的一律不动；`--dry-run` 只列候选（类别 / 目标 / 原因），不删任何东西 |
| `sandpipe baseline` | 对 `origin/main` 跑一次完整门槛，只报告 |
| `sandpipe promote <分支>` | 为集成分支对 `baseBranch` 开 PR（只开不合并，交给人审核）：正文列出分支上合入的议题和相对 `baseBranch` 的提交数；同一分支已有 open PR 时只更新正文 |
| `sandpipe todo [--scope …]` | 只读列出等人处理的待办清单——stuck、pr-open（带 PR 链接）、needs-triage、main-broken 的议题：每项带链接、要做的动作和等了多久，超过 24 小时的排前标出；套用范围（main-broken 这类仓库级议题不受限），没设范围就显示全部；等待起点取 `.sandcastle/logs/events.jsonl` 里对应通知事件的时间，没有退回议题的更新时间 |
| `sandpipe notify --test` | 对配置的每个通知目标各发一条测试消息，逐个目标报成功或失败；URL 和密钥只查有没有值，不回显 |
| `sandpipe update` | 把 `.claude/` 下本工具的文件刷成当前版本，和模板不同的按 onboard 的规则询问；装过全局 skill 的话一起刷新 |
| `sandpipe skill` | 把 `/prep-ticket` 装到 `~/.claude/skills/`，没接入 sandcastle 的仓库也能用（同名时它盖过项目里的那份，`update` 会顺带刷新） |
| `sandpipe upgrade` | 安装最新版本 |
| `sandpipe --version` | |

GitHub 和 GitLab 都支持。GitLab 上没有 Request changes：reviewer 打回 PR 只认 `/sandcastle` 评论；可信作者是项目成员里 Developer（30）及以上。GitLab 的检查要有项目可用的在线 Runner（项目、群组或共享）才跑得起来：`sandpipe runner setup` 在跑控制进程的机器上围绕 Podman 起一个，doctor 会在查不到在线 Runner 时提醒（说明与 podman.sock 的风险见 docs/config.zh-CN.md 的「已知限制」）。

## 许可证

Apache License 2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。`sandpipe` 这个名称不随许可证授予商标使用权（Apache-2.0 第 6 条）。
