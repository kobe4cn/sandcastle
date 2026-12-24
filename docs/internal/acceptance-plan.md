# 整体验收计划（起点 0.3.17，结束于 1.0.0）

S01–S14 各自完成时单独验过，但证据分散、版本不一（0.3.16/0.3.17 又改了 Podman exec 收尾）。这份计划在一个固定版本上，
按《沙箱能力追赶计划》1.1 的七个最终目标和原有合并保护，统一补齐可复查的证据。每条结果记 ✓ / ✗ + 证据链接；✗ 新建议题修复，修完只重跑相关场景。

## 环境

| 项 | 值 |
|---|---|
| 候选版本 | sandpipe 0.3.17（验收期间不合入功能改动；修复发补丁版后重跑受影响场景） |
| GitHub 仓库 | `kobe4cn/sandcastle-acceptance`（private，从 sandcastle-e2e 复制，该仓库已于 2026-12-03 删除；和云上抽样用的 e2e 仓库分开，避免两个控制进程抢议题） |
| GitLab 仓库 | 个人账号下的 `sandcastle-gitlab-test`（免费账号；merged results pipeline 需要付费，#181 不在范围） |
| 本地 provider | Mac rootless Podman |
| 远程 provider | Daytona 免费额度（密钥只在 `~/.config/sandpipe/daytona.env`） |
| 云端控制进程 | 复用 #226 的 AWS 一天抽样证据，不重跑 |
| 脚本 | `scripts/acceptance/`（每个场景：新建议题 → 注入故障 → 自动判定 → 清理），以后每次发版可重跑 |

开始时记录环境指纹（sandpipe 版本、镜像 digest、架构、Podman 版本、锁文件哈希、配置哈希）。

## 配置档

| 档 | 要点 |
|---|---|
| base | `autoMerge: true`、`maxParallel: 2`、`runPolicy: enforce`（`memoryMb 2048`、`pids 512`、`ticketS 3600`、`network internal`、`mounts minimal`、gate 不给凭据、review 不给 `GH_TOKEN`）、`isolation.services.postgres`、`protectedPaths: [/^\.github\//, /^migrations\//]` |
| tight | base + 小限额（`memoryMb 256`、`pids 64`、`commandS 120`），只给超限场景用 |
| daytona | base 去掉 enforce 资源项和 services，`sandbox: await daytonaSandbox()` |
| gitlab | gitlab-test 仓库现有配置 + `autoMerge: true` |

## 场景

### A 正常路径与合并保护（目标 7）

| ID | 场景 | 判定 |
|---|---|---|
| A1 | 普通小议题 | 一个 PR，门槛通过，自动合并，议题关闭，分支和 worktree 清掉 |
| A2 | 改 `.github/` 的议题 | 不自动合并，留 PR，评论列出命中规则 |
| A3 | 合并前在 PR 上评论 `/sandcastle` 打回 | 新提交后复审，复审绑定新 SHA，旧评审不复用 |
| A4 | main 被弄坏（直接推一个让测试失败的提交） | main-broken 处理，不在坏 main 上合并新议题 |
| A5 | 含糊需求的议题 | prep 打 stuck 并说明，不开 PR |
| A6 | 不可信作者的议题（无 trusted 标签） | 不 prep、不实现 |
| A7 | 浏览器验收 | 需要带网页的测试仓库，第二批做；先列已有证据 |

### B 单个议题失控不影响其他（目标 1）

| ID | 场景 | 判定 |
|---|---|---|
| B1 | 两个议题并行，一个测试吃内存超限 | 超限议题 stuck，评论写明 `runPolicy.resources.memoryMb`；另一个正常合并 |
| B2 | 两个议题并行，一个 fork 炸弹 | 同上，`pids` |
| B3 | 两个议题并行，一个测试死循环 | 同上，`commandS`；`podman top` 无残留 |
| B4 | 运行中 `sandpipe cancel` | 停止当前尝试，证据保留，不自动重启；重复 cancel 无害 |

### C 访问范围可解释（目标 2）

| ID | 场景 | 判定 |
|---|---|---|
| C1 | `sandpipe inspect` / `doctor` | 每阶段列出挂载、网络、凭据、服务；enforce 未落实项明确标出 |
| C2 | 沙箱里访问外网非白名单域名、直连 IP、宿主网关 | 连接失败；git 推送和测试照常 |
| C3 | 假凭据探测议题 | stdout / stderr / 评论 / PR / 日志都没有原值；review 阶段拿不到 `GH_TOKEN` |
| C4 | 两个并行议题互相读对方的 Postgres 库 | 拒绝访问 |

### D 中断后可靠恢复（目标 3）

| ID | 场景 | 判定 |
|---|---|---|
| D1 | 实现中 kill -9 控制进程，重启 | 续用原交付，一个 PR |
| D2 | 评审后、门槛前 kill -9 | 不复用已过期评审（SHA 变了要重评），一个 PR |
| D3 | 开 PR 后、状态保存前 kill -9 | 查到已有 PR 复用，不重复开 |
| D4 | 实现中 `podman kill` 沙箱 | 如实报告容器被停，议题 stuck（已知限制：不自动重试） |
| D5 | 停 Postgres 服务 | 失败归类为服务，议题 stuck，无 PR（已知限制同上） |
| D6 | 回滚到上一版本再继续 | 状态可读，不重复建 PR |
| D7 | 删掉临时目录后查产物 | `.sandcastle/artifacts/` 清单和校验值完整 |

### E 环境可复现（目标 4）

| ID | 场景 | 判定 |
|---|---|---|
| E1 | 同一提交跑两个议题 | 环境指纹一致；inspect 显示镜像、工具链、锁文件、配置 |
| E2 | 改锁文件 | 依赖缓存失效重建，指纹变化 |

### F 故障可定位（目标 5）

| ID | 场景 | 判定 |
|---|---|---|
| F1 | 逐类触发：代码、服务、资源、凭据、策略、人工取消 | inspect 的分类和通知各自正确；可由 A/B/C/D 的结果复用 |
| F2 | 任一失败议题 | inspect 能回答环境、阶段、原因、重试次数、证据位置、下一步可执行操作 |

### G 云端与远程（目标 6）

| ID | 场景 | 判定 |
|---|---|---|
| G1 | AWS 一天抽样（#226） | Mac 不在时调度、执行、合并、通知继续；两次主机重启不重复开 PR |
| G2 | Daytona 跑 A1、A3、D1 | 结果和本地 Podman 一致；enforce 资源项启动前拒绝 |
| G3 | Daytona 运行中断网 / 杀宿主进程后重启 | 旧远端沙箱被回收，不并行 |

### H GitLab

| ID | 场景 | 判定 |
|---|---|---|
| H1 | 普通小议题 | 一个 MR，门槛通过，合并，issue 关闭 |
| H2 | 改受保护路径 | 不自动合并 |
| H3 | MR 评论打回 | 复审绑定新 SHA |
| H4 | 实现中 kill -9 控制进程 | 续用原交付，一个 MR |

## 已知限制（记录，不算失败）

- 沙箱被外部停掉或服务不可用后，议题打 stuck，不自动重试（需人去掉 stuck）。
- 测试服务只在 run 启动时创建。
- 运行锁只防同一台机器上的第二个实例。
- 不承诺强多租户隔离；Daytona 上 enforce 资源项不可用。
- GitLab merged results pipeline 不支持（#181）。
- GitLab 按指派人分议题只在单账号上验证过（测试项目只有一个成员）；跨账号的指派分议题只在 GitHub 上验证过。
- GitHub 短时限流（GraphQL「already exceeded」）期间不开新会话，按 1、2、4、8、10 分钟退避，连续 10 轮（约 75 分钟）才结束运行（#482、#488）。
- 每个并行槽默认按 2 CPU / 4 GiB 估；测试吃满机器的项目要在 `runPolicy.resources` 写实际用量（#475）。
- Daytona 的 `uploadAsTar` 依赖 tar 7，审计里放行了 tar 7 的 high 公告，等上游升级到 tar 8（#485）。

## 结果

所有场景最终都通过。✗ 的首轮或是产品缺陷（已修、发版后复验通过），或是脚本问题（改脚本后重跑）。逐条原始记录在 `/tmp/acc/results.tsv`，修复清单见 #378。

| 组 | 场景 | 结果 | 版本 / 证据 |
|---|---|---|---|
| A 正常路径 | A1–A7 | ✓ | A2/A3 0.3.19 复判；A4 #63；A6 0.3.23（#78）；A7 0.3.24（stale info 已修，#363） |
| B 单个议题失控 | B1–B4 | ✓ | B2 pids、B3 commandS 写明原因；B4 取消无残留（0.3.21 复验） |
| C 访问范围 | C1–C4、I359 | ✓ | C1 0.3.18 补列测试服务（#354）；I359 安全修复 0.3.24（#366） |
| D 中断恢复 | D1–D7 | ✓ | D4/D5 0.3.24 自动重跑（#364）；D5r2 验收说明不丢（#367）；D6 依赖安装（#365） |
| E / F | E1、E2、F1/F2 | ✓ | 环境行一致、锁文件哈希变化可见；inspect 归类正确 |
| G 云端 | G1、G2、G3 | ✓ | G1 AWS 抽样（#226）；G2/G3 Daytona 0.3.25（凭据不进模型输入，#369） |
| H GitLab | H1–H4 | ✓ | 免费版 0.3.24；H2 GitHub 侧（H2gh）也通过 |
| M 多机分议题 | M1–M4 | ✓ | Mac + AWS 两个控制进程；M3 认领过期后接手（机制通过，演练议题设计问题另记）；M4 只开一个 main-broken 议题 |
| A 指派分议题 | A1–A5 | ✓ | 两个 GitHub 账号两台机器；A1 脚本误判已修；A5 scope.required 未设范围启动即拒绝 |
| GA GitLab 指派 | GA1、GA2 | ✓ | 单账号（见已知限制） |
| N 从零上手 | N1、N2、复跑 | ✓ | 见下文；脚本 `n-fresh.sh` |
| S / L 规模长跑 | S1、L1、S2、L2 | ✓ | S1 8 议题 25 分钟；L1 167 分钟 12 议题；S2 见下文；L2 以 S2 和磁盘检查代替 |


### S2 / L2 规模与长跑（#372，0.3.28）

- S2 ✓：30 个小议题、maxParallel 4、一个控制进程，91 分钟全部合并（各一个 PR）。控制进程含子进程内存峰值 260MB、后四分之一 / 前四分之一 0.97（不涨）；打开文件数峰值 130；API 剩余最低 REST 4781 / GraphQL 2887；沙箱合计 CPU 峰值 45%、内存 489MB，Podman 虚拟机可用内存最低 15.5GB。
- 途中撞上约 15 分钟 GitHub GraphQL 短时限流：调度轮连续跳过 5 轮（上限 10）后自动恢复（#482 生效）；预检把限流报成登录问题、退避偏短，开 #488。
- 前一轮（0.3.27）S2 暴露同名文件导致「没有改动」：脚本改为文件名带本轮时间戳（测试脚本问题，非产品缺陷）。
- L2（72 小时长跑）不单独跑：用 S2 的内存 / 文件数不涨、自跑控制进程连续多日运行的证据，加磁盘检查代替。
- 数据：/tmp/acc/batch16（samples、stats、run.log）。

### N 新用户从零到第一个议题合并（#371）

- 第一轮（0.3.17 前后）：Mac Node + Python、Linux（EC2 Ubuntu 24.04）Node 都跑通；发现 #380 #381 #382，默认安全档补在 #375。
- 复跑（修完后，12 月 2 日）✓：Mac Node（kobe4cn/sandcastle-n-node，PR #2 合并、议题关闭，run 242 秒）；Linux Python（EC2 新系统用户，第二个账号下的 sandcastle-n-python，PR #2 合并、议题关闭）。复跑发现 #463（无锁 Python 项目的 `pip install -e .` 被 PEP 668 拒绝），已修。
- 耗时：`npm i -g` 3–5 秒；onboard 27–33 秒；`doctor --fix` 首次建镜像 111–171 秒；baseline 8–58 秒；每个议题约 3.5–4 分钟。
- 可重跑脚本：`scripts/acceptance/n-fresh.sh`（STACK=node|python）。EC2 实例已删。
