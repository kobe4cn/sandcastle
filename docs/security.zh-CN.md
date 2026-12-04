# 安全模型

中文 | [English](security.md)

sandpipe 在沙箱里跑 agent、自动合并 PR。这份文档是它的威胁模型：保护哪些资产、假设哪些攻击者、每条隔离边界靠什么机制和配置项保证、现在怎么验证，以及同样重要的——明确不承诺什么。决定本身记在 [ADR 0012](adr/0012-isolation-threat-model.md)；沙箱运行策略的字段说明见 [docs/config.zh-CN.md](config.zh-CN.md) 的 `runPolicy` 一节。

## 资产

- **凭据**：`.sandcastle/.env` 里的 Claude token（`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`）、forge token（`GH_TOKEN` / `GITLAB_TOKEN`，或 agentApp 现签的安装 token）、通知 webhook URL，配了 `artifacts.s3` 时还有 aws 凭据。
- **宿主机仓库的写权限**：`.git` 的 hooks 和 config（改了它们，宿主机下次跑 git 就在宿主机上执行攻击者的代码）、`refs/remotes/origin/main`（挪了它，宿主机会算错改动范围）、宿主机工作目录里的文件。
- **其他票的代码和测试数据**：并行票的 worktree 和 gitdir、共享测试服务里别的票的租户数据。
- **验收产物**：浏览器验收的截图和清单，合并结论依赖它们。

## 攻击者

- **恶意票内容**：仓库公开时，票的标题、正文、评论都是注入入口（ADR 0006），目标是诱导 agent 放宽自己的边界、或把恶意改动推过合并门槛。
- **被注入的依赖**：install 阶段装进沙箱的包可能投毒（构建脚本、postinstall）；被注入的代码在沙箱里跑，够得着挂载进来的文件和沙箱 env。
- **被诱导的 agent**：提示词注入让 agent 主动改受保护的配置、把改动推进受保护路径、或把凭据带出沙箱。威胁模型按「agent 可能被说服」算，不按「agent 永远听话」算。

## 隔离边界

每条边界的机制、对应配置项、现在的验证方式和覆盖它的自动化探针（验证列的是单元测试文件；探针列的是 `test/probes/` 的真容器测试，默认跳过，整体验收时由人在 Podman 宿主机上设 `SANDPIPE_PROBES=1` 实跑；填「—」的边界还没有探针）：

| 边界 | 靠什么保证 | 配置项 | 现在的验证 | 自动化探针 |
|---|---|---|---|---|
| 跨票文件 | 一票一个 worktree；`mounts.mode: "minimal"` 下宿主 `.git` 整体只读，只把提交要写的 objects、logs、本票分支的 refs 目录和本 worktree 的 gitdir 叠成可写，别的票的 gitdir 不可写（#359 去掉了上游留下的可写锚点） | `runPolicy.mounts.mode` | `test/sandbox-mounts.test.ts`（「minimal 下去掉上游挂在 .git 之下的可写锚点（别的票的 gitdir 不可写）」） | `test/probes/cross-ticket.test.ts` |
| 跨票数据库 | 每票一个租户：PostgreSQL 的库加同名角色、Redis 的 ACL 用户加键前缀，名字由仓库哈希、票号、时间戳和随机后缀生成；租户密码只在控制进程内存里，SQL / ACL 经 stdin 传入 | `isolation.services` | `test/sandbox-services.test.ts`（两张票并行建租户名字两两不同、argv 里不含任何密码） | `test/probes/cross-ticket.test.ts` |
| 宿主网络 | `network.mode: "internal"` 下容器只接没有出网路由的 internal 网络，经出口代理按域名白名单转发 443 的 HTTPS；直连 IP、外部 DNS、宿主网关都没有路由；测试服务不发布端口到宿主机（ADR 0011） | `runPolicy.network.mode` | `test/sandbox-network.test.ts`（白名单外的请求一律 403、doctor 列网络范围） | `test/probes/network-credentials.test.ts` |
| 凭据不外泄 | 凭据不在容器环境变量里（受管键清空）、不在文件里（prep 的 `.env` 用 `/dev/null` 盖住）、不在进程命令行上（按阶段经 stdin 注入）、不进模型输入（凭据行后经 `cat` 转成管道，#369）；离开流水线的文字统一脱敏 | `runPolicy.credentials`、`redactOutput`、`agentApp` | `test/sandbox-credentials.test.ts`、`test/models.test.ts`、`test/redact.test.ts` | `test/probes/network-credentials.test.ts`（env / 文件 / 进程参数）、`test/probes/model-input-protected.test.ts`（模型输入） |
| 注入推到受保护路径 | 票的最终 diff 命中 `protectedPaths` 就不自动合并、留 PR 给人；判合并的源文件（`src/sandbox/`、`src/trust.ts`、forge 评论过滤、`protected-paths`）本身受保护，改它们要人打 `sandcastle:allow-protected`；取不到 diff 时也留 PR（fail-closed）；评论和标记只认可信作者 | `protectedPaths`、`trustedAuthors` | `test/protected-paths.test.ts`、`test/trust.test.ts`（agent 身份开的票不可信） | `test/probes/model-input-protected.test.ts` |
| 产物清单 | 浏览器验收截图带 sha256 清单：写完立刻校验一次，不通过只记一条 incomplete 事件、不挡验收（清单是证据）；恢复合并时再校验，不通过就不复用上次的验收结果、交回 build 重新验证；篡改文件、损坏清单都能报出来；清单签名（区分「文件被改」和「清单被换」，#410）计划中，上线前不承诺防清单替换 | 无（自动） | `test/artifacts.test.ts`（改一个字节、清单 JSON 损坏、清单缺失都校验失败） | 无 |

新项目 onboard 生成的默认配置就是收紧的：

```ts
runPolicy: { mode: "enforce", mounts: { mode: "minimal" }, network: { mode: "internal" } }
```

## ECS 沙箱

ECS Fargate 沙箱把每张票放到自己 AWS 账号里的一个任务上跑，替代本机 Podman 宿主（决定见 [ADR 0015](adr/0015-ecs-fargate-sandbox.md)；手册见 [ecs-sandbox.zh-CN.md](ecs-sandbox.zh-CN.md)）。它的边界由这些机制构成：

- **每张票一个 Fargate 任务，不共用内核**：每张票一个自己的任务（Fargate 微虚拟机），票结束即停止——不像 Podman 沙箱那样所有票共用宿主内核和运行用户（ADR 0015）。
- **执行服务令牌**：每个任务一个 32 字节随机令牌，进任务环境变量的只有它的 sha256（`SANDPIPE_EXEC_TOKEN_SHA256`）。明文只在控制进程内存里、只进 Authorization 头，另存一份到仓库外仅本用户可读的文件（`${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens/<任务 ID>`，0700 目录、0600 文件），供同一台机器、同一个用户下跑 `sandpipe preview` 用，close 和孤儿回收时删除（依据：`src/sandbox/ecs.ts` 文件头）。
- **沙箱 env 不进 RunTask**：RunTask 请求会被 CloudTrail 原样记录、经 `ecs:DescribeTasks` 读得到，所以沙箱的环境变量留在控制进程里、随每次 `/exec` 请求体走带令牌的通道；进任务环境的只有令牌 sha256、`SANDPIPE_EXEC_IDLE_MS` 和 internal 模式下的代理变量（依据：`src/sandbox/ecs.ts` 文件头）。
- **AWS 凭据不进任务**：控制进程经 EC2 实例角色（宿主机默认凭据链）认证；自动注册的任务定义不设任务角色，栈给任务的只有一个执行角色（拉镜像、写日志）——ADR 0015、`deploy/aws/ecs-sandbox.yaml`。自己写进 `.sandcastle/.env` 的 `AWS_*` 键会像其他键一样随沙箱 env 走：要用 `runPolicy.credentials.allow` 把关。
- **internal 模式**：任务走私有子网、不配公网 IP；出站只到控制进程宿主机上的白名单代理（3128 端口）和可选的 VPC 端点（ADR 0015）。
- **不留孤儿计费**：控制进程收到 SIGINT / SIGTERM 时停掉本次运行的任务；执行服务在没有进行中的请求、且 `runPolicy.timeouts.ticketS`（默认 3600 秒）内没收到请求时自行退出、任务随之结束（依据：`src/sandbox/ecs.ts` 文件头）。

## 不承诺的

- **强多租户**：Podman 沙箱下所有票共用同一个宿主（虚拟机）内核和运行用户，不要用 sandpipe 同时跑互不信任的租户。ECS 沙箱用 Fargate 微虚拟机隔开各票，但凭据和仓库写权限仍集中在同一个控制进程，一台实例跑互不信任的租户同样不安全（ADR 0015）。
- **容器逃逸和内核漏洞**：容器隔离靠内核，内核被攻破或容器逃逸不在防护范围内。
- **侧信道**：同机并行的票可能从资源占用、时序推断彼此的信息。
- **宿主机被攻破**：宿主机本身失守（凭据、SSH、别的进程）时，沙箱里的边界没有意义。
- doctor 里带 ⚠ 的挂载 / 网络项和标成不支持 / 未验证的项，就是还没落实的部分。

## 延伸阅读

- [ADR 0003 受保护路径挡自动合并](adr/0003-protected-paths.md)、[ADR 0004 自举：运行版本与被改代码隔离](adr/0004-self-hosting-version-isolation.md)、[ADR 0006 票的来源只认可信作者](adr/0006-trusted-ticket-sources.md)、[ADR 0008 决定沙箱边界的代码受保护](adr/0008-sandbox-boundary-protected.md)、[ADR 0011 测试服务：网络、归属与回收](adr/0011-test-services-network-and-ownership.md)、[ADR 0012 隔离威胁模型](adr/0012-isolation-threat-model.md)、[ADR 0015 ECS Fargate 沙箱：每票一个任务，控制进程在同一 VPC](adr/0015-ecs-fargate-sandbox.md)。
- [docs/config.zh-CN.md](config.zh-CN.md) 的 `runPolicy` 一节：字段、三态（已实施 / 不支持 / 未验证）和默认值。
- [ecs-sandbox.zh-CN.md](ecs-sandbox.zh-CN.md)：ECS Fargate 沙箱使用手册——前置条件、部署、配置、费用控制。
