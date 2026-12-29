# ECS 沙箱使用手册

中文 | [English](ecs-sandbox.md)

面向第一次把 sandpipe 跑在 AWS ECS Fargate 上的用户：照着本文从零跑通，用完能拆干净。设计依据是 ADR 0015。参数的完整语义都在 [docs/config.zh-CN.md](config.zh-CN.md)（「ECS 沙箱（部署）」一节，以及「可选」表里 `sandbox: await ecsSandbox(opts)` 那一行），本文按步骤组织、不重复它们。示例一律用占位符（`<account-id>`、`vpc-xxxx`），替换成自己的值。

## 适用场景与架构

ECS 沙箱把每个议题放进你自己 AWS 账号里的一个 Fargate 任务。控制进程（`sandpipe run`）跑在一台 EC2 上：经 AWS API 创建 / 停止任务，再经任务里的执行服务（监听 :7000）在私有 IP 上执行命令、跑 agent 会话和门槛。任务的仓库由控制进程以 bundle 同步进去（不是从 GitHub clone），agent 产出的提交与文件经执行通道取回宿主机。

```mermaid
flowchart LR
    subgraph ec2["控制进程所在的 EC2（与任务同 VPC）"]
        run["sandpipe run（控制进程）"] --- proxy["白名单代理（仅 internal，:3128）"]
    end
    subgraph task["每个议题一个 Fargate 任务"]
        exec["执行服务（:7000）"]
        agent["agent 会话 / 门槛命令"]
    end
    forge["GitHub / GitLab"]
    ecr["ECR / CloudWatch Logs"]
    run -- "RunTask / StopTask（实例角色凭据）" --> task
    run <-- "私有 IP 上的 /exec（随机 token）" --> exec
    exec --- agent
    agent -- "走任务出站（default 公网 / internal 代理＋端点）" --> forge
    task -- "拉镜像 / 送日志" --> ecr
```

和本地 Podman 沙箱的取舍：

| 维度 | 本地 Podman 沙箱 | ECS 沙箱 |
| --- | --- | --- |
| 隔离 | 与控制进程同机、共享一个内核 | 每个议题一个独立 Fargate 任务，跑在自己的账号与 VPC 里 |
| 计费 | 本机资源，不另计费 | 按任务运行时长计费（vCPU / 内存·秒），任务停了就停 |
| 本机依赖 | 要装好并跑得起 podman | 本机不跑沙箱容器；只在自动构建镜像时需要 podman 或 docker |
| 适合 | 单机、成本敏感、议题量不大 | 要更强隔离、多议题并行、控制进程常驻 EC2 |

## 前置条件

### AWS 侧

- 一个 AWS 账号和选定区域（示例里 `<region>` 都指它），本页所有命令在同一条 `AWS_DEFAULT_REGION` / 配置链下执行。
- 一个 VPC 和至少两个公有子网（`SubnetIds` 要多个可用区才稳）；internal 模式还要私有子网和它们的路由表，且 VPC 的 DNS 解析与 DNS 主机名都得开着（接口端点的私有 DNS 依赖这两项）。
- 任务与控制进程必须在同一个 VPC 里（执行服务只走私有 IP）。

### 控制进程所在的 EC2

- 与任务同 VPC；挂着一个实例角色，控制进程经 AWS 默认凭据链用它调 ECS / ECR / CloudFormation（凭据从不进任务）。
- 部署栈之后要把栈输出 `ControllerPolicyArn` 指向的策略挂到这个实例角色上（不加的话任务起不来、查不了任务）。
- 还要把栈输出 `ControllerSecurityGroupId` 挂到实例上：任务安全组只放行来自它的 TCP 7000 与预览端口段，不挂就连不上执行服务。
- 装好 `aws` CLI 并配好凭据——`sandpipe doctor` 的 ECS 检查组都是经它探的。
- 在容器里跑控制进程时 IMDS 够不到（hop limit 1），internal 模式要显式填 `proxyHost` 并用 host 网络（见「排错」）。

### 本机工具与 npm 依赖

- 宿主机要有 podman（没有时退回 docker）：自动构建 / 推送镜像用。自己给 `image` + `taskDefinition` 时不需要。
- 可选 peer 依赖要装在 sandpipe 旁边：`@aws-sdk/client-ecs`、`@aws-sdk/client-ecr`（只有自动构建路径加载它——配了 `image` 的项目不需要）、`@aws-sdk/client-cloudformation`：

```sh
pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-ecr @aws-sdk/client-cloudformation
pnpm exec sandpipe run
# 或者一次性跑：
pnpm dlx --package sandpipe --package @aws-sdk/client-ecs --package @aws-sdk/client-ecr \
  --package @aws-sdk/client-cloudformation sandpipe run
```

## 部署 CloudFormation 栈

模板随 npm 包发布（`deploy/aws/ecs-sandbox.yaml`），releases 仓库的同一路径、每个 release 的资产 `ecs-sandbox.yaml` 里也都有。栈名随意，后面配置里的 `stack` 要与它一致（本文都用 `sandpipe-ecs-sandbox`）：

```sh
# 默认模式：任务放公有子网、带公网 IP、出站不限
aws cloudformation deploy --template-file deploy/aws/ecs-sandbox.yaml --stack-name sandpipe-ecs-sandbox \
  --parameter-overrides VpcId=vpc-xxxx SubnetIds=subnet-xxxx,subnet-xxxx \
  --capabilities CAPABILITY_IAM
# internal 模式：任务放私有子网、无公网 IP，出站只到白名单代理与 VPC 端点
aws cloudformation deploy --template-file deploy/aws/ecs-sandbox.yaml --stack-name sandpipe-ecs-sandbox \
  --parameter-overrides VpcId=vpc-xxxx SubnetIds=subnet-xxxx,subnet-xxxx \
    PrivateSubnetIds=subnet-xxxx,subnet-xxxx EnableVpcEndpoints=true \
    PrivateRouteTableIds=rtb-xxxx,rtb-xxxx S3PrefixListId=pl-xxxx \
  --capabilities CAPABILITY_IAM
```

参数逐个说何时要填（语义细节与已知坑见 [docs/config.zh-CN.md](config.zh-CN.md) 的「ECS 沙箱（部署）」一节）：

| 参数 | 何时要填 |
| --- | --- |
| `VpcId` | 必填。任务所在的 VPC，控制进程的 EC2 必须也在其中 |
| `SubnetIds` | 必填。默认模式任务放的公有子网（逗号分隔，建议跨可用区） |
| `PrivateSubnetIds` | internal 模式必填。私有子网（逗号分隔）；开端点时接口端点也挂这些子网 |
| `EnableVpcEndpoints` | internal 模式开（`"true"`）。不开端点时私有子网里的任务拉不到镜像、起不来；默认 `"false"`，无固定费用 |
| `PrivateRouteTableIds` | 开端点时必填。私有子网的路由表（逗号分隔），S3 网关端点的路由写进去 |
| `S3PrefixListId` | internal 模式填。S3 托管前缀列表 `com.amazonaws.<region>.s3` 的 `pl-` id，接口端点没有 GetAtt 只能手查手填 |
| `EndpointClientCidr` | 可选。同 VPC 里别的要用 ECR / Logs 的工作负载的 IPv4 CIDR（一般填 VPC 的 CIDR）；留空不加规则 |
| `LogRetentionDays` | 默认 7。任务日志组的保留天数 |
| `PreviewPortFrom` / `PreviewPortTo` | 默认 3000 / 3999。`sandpipe preview` 探任务的端口段，不得覆盖 5432 / 6379 / 7000（测试服务与执行服务） |

栈建出的东西：ECS 集群（注册 `FARGATE` 与 `FARGATE_SPOT` 两个容量提供者）、ECR 镜像库（生命周期只留最近 10 个镜像）、CloudWatch 日志组、各安全组、任务执行角色与控制进程的最小权限策略；开端点时还有三个接口端点、一个 S3 网关端点和 ECR 的 pull-through 缓存规则。所有资源都带 `sandpipe=ecs-sandbox` 标签。更新栈就是用同样的命令再 deploy 一遍。

Outputs 这样读：

```sh
aws cloudformation describe-stacks --stack-name sandpipe-ecs-sandbox --query 'Stacks[0].Outputs'
```

`ClusterArn`、`RepositoryUri`、`TaskSecurityGroupId`、`ExecutionRoleArn`、`LogGroupName`、`SubnetIds` 由沙箱配置自己消费，不用手抄；internal 模式多出 `InternalTaskSecurityGroupId` 与 `PrivateSubnetIds`。要手动做的是把两样东西挂到控制进程的 EC2 上：

```sh
# 策略挂实例角色（把 <role-name> 换成 EC2 的实例角色）
aws iam attach-role-policy --role-name <role-name> --policy-arn <ControllerPolicyArn 的输出值>
# 安全组挂实例（--groups 是整体替换，把原有安全组一起列上）
aws ec2 modify-instance-attribute --instance-id <instance-id> \
  --groups <原有安全组…> <ControllerSecurityGroupId 的输出值>
```

## 项目配置

最小配置只要栈名（区域缺省取 `AWS_REGION`）：

```ts
import { defineProject, ecsSandbox } from "sandpipe";

export default defineProject({
  // ……其余按项目填……
  sandbox: await ecsSandbox({ stack: "sandpipe-ecs-sandbox" }),
});
```

常用组合一：internal 网络 + 测试服务（`runPolicy.network.mode` 配好的值会自动注入 `opts`，不用再传一遍；服务以 sidecar 容器跑在任务里，internal 下镜像来源有限制，见 config 的部署节）：

```ts
export default defineProject({
  // ……其余按项目填……
  runPolicy: { network: { mode: "internal" } },
  isolation: {
    services: {
      postgres: {},
      redis: {},
    },
  },
  sandbox: await ecsSandbox({ stack: "sandpipe-ecs-sandbox" }),
});
```

常用组合二：Spot 容量 + checkpoint + 资源大小（`resources` 配好的值同样自动注入；向上取到 Fargate 合法组合）：

```ts
export default defineProject({
  // ……其余按项目填……
  runPolicy: { resources: { cpus: 2, memoryMb: 4096 } },
  sandbox: await ecsSandbox({
    stack: "sandpipe-ecs-sandbox",
    spot: true, // 走 FARGATE_SPOT，被回收自动重跑（见「排错」）
    checkpointS: 300, // 默认 300 秒，0 关闭
  }),
});
```

其余选项一句话过一遍（细节与默认值见 [docs/config.zh-CN.md](config.zh-CN.md)「可选」表的 `sandbox: await ecsSandbox(opts)` 行）：`image` + `taskDefinition` 给现成镜像与任务定义（两者要匹配，单给 `taskDefinition` 是配置错误；这条路径没有空闲兜底，见下文）；都不给则按 `.sandcastle/Containerfile`（`containerfile` 可改）自动构建推送；`arch` 缺省 `arm64`；`assignPublicIp` 缺省 `true`、internal 下忽略；`readyTimeoutS` 缺省 300；`proxyHost` 缺省取 EC2 实例元数据的 local-ipv4。

`runPolicy` 在 ECS 下的生效情况（与 config 的 `runPolicy` 行一致）：生效的是 `timeouts.stageS` / `timeouts.ticketS` / `timeouts.commandS` 与 `network.mode`；`resources.cpus` / `memoryMb` 与任务定义的 CPU / 内存一致才算生效、否则按不支持处理；`resources.pids` 不支持。`commandS` 超时直接 SIGKILL 整个进程组（没有本地 Podman 的 TERM→宽限→KILL），退出码 124 带超时说明行。其余字段（`mounts.mode`、`credentials.*`）在 ECS 上属于未验证，`mode: "enforce"` 下配了它们会拒绝启动——配 `runPolicy` 时只留上面这些。

## 运行与验证

`sandpipe doctor` 配了 ECS 沙箱才多出「ECS 沙箱」检查组，逐项是：`aws` CLI 可用；栈存在且 Outputs 齐（`ClusterArn` / `TaskSecurityGroupId` / `SubnetIds` 缺一不可）；控制进程有 `ecs:DescribeTasks` 权限（探的是 `ControllerPolicyArn` 有没有挂）；按需 Fargate vCPU 配额（L-3032A538）装不装得下 `maxParallel` 个任务；宿主机 podman / docker 可用。任何一项 fail 都先修再跑。

第一次 `run` 时（不给 `image` / `taskDefinition` 的自动路径）：宿主机按内容哈希构建镜像——项目的 Containerfile 加上执行服务脚本的 `COPY` 与 node 的 `ENTRYPOINT`（基础镜像要带 node ≥ 22 与 bash），内容不变就不重建（ECR 里已有同标签时跳过构建引擎）；构建、推送各记一行耗时。然后注册任务定义：族名 `sandpipe-<仓库哈希前 8 位>`（配了 services 再加 `-<8 位>`），镜像、CPU、内存、架构都吻合时复用已有的，旧 revision 不自动清理。

任务在 AWS 侧带三个标签：`sandpipe.repo`（本机仓库路径哈希，16 位十六进制——同机不同仓库互不干扰）、`sandpipe.run`（本次控制进程的运行 ID）、`sandpipe.issue`（议题号，知道时才有）。看任务：

```sh
CLUSTER=<ClusterArn 的输出值>
aws ecs list-tasks --cluster "$CLUSTER" --desired-status RUNNING
aws ecs describe-tasks --cluster "$CLUSTER" --tasks <task-arn> --include TAGS \
  --query 'tasks[0].tags[?starts_with(key, `sandpipe.`)]'
```

按议题号找任务就是对 RUNNING 任务逐个 describe 再筛 `sandpipe.issue` 标签（`sandpipe preview` 自己就是这么找的）。

预览：`sandpipe preview <议题号>` 在 ECS 下没有网关、没有 token——按 `sandpipe.issue` 找本仓库正在跑的任务，配了 `preview.command` 就经执行服务在任务里后台起它（输出进 `/tmp/sandpipe-preview.log`），然后 TCP 等任务私有 IP 上的端口（60 秒），打印 `http://<私有IP>:<端口>`。地址只在 VPC 内可达，所以要在控制进程那台机器上跑；起命令要读 `create` 写下的令牌文件（`${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens/`），所以要用建任务的那个用户跑。命令拿得到 `isolation.services` 推出的连接变量（`DATABASE_URL`、`REDIS_URL`…），拿不到 `.env` 与 `isolation.env(runId)` 的变量。`--close` 只打印一段说明——没有网关可拆，地址随任务一起消失。

## 退出、孤儿任务与费用

三层兜底保证任务不会在你不管它之后一直计费：

1. **Ctrl-C / SIGTERM**：控制进程退出前停掉本次运行在本仓库的任务（正在创建、还没交接的也在内），与退出通知共享 10 秒封顶、并行发 StopTask，失败只告警。
2. **空闲兜底**：每个任务的执行服务在「没有进行中的请求、且连续 `runPolicy.timeouts.ticketS`（默认 3600 秒）没收到请求」时自行退出、任务随之结束（进行中的请求不算空闲，agent 长会话不会被误杀）。注意自己给 `image` / `taskDefinition` 时跑的是旧执行服务脚本，没有这层兜底。
3. **启动回收**：控制进程拿到运行锁后先按标签停掉本仓库**其他运行**留下的 RUNNING 任务——宿主机崩溃或断网留下的孤儿不会和新一轮会话并行跑。

费用构成与控制建议：

- **Fargate 计算**：按 vCPU 与内存·秒计费，只有任务在跑才计。控制建议：`resources` 按实际需要给（缺省 2 vCPU / 4096 MB，能小就小）；可容忍中断的议题开 `spot: true`（Spot 价格通常低于按需）；`maxParallel` 控制并行任务数。
- **VPC 端点**：开启后接口端点按小时计费（config 的估算约 20–30 美元/月，随可用区数变化）——不用 internal 就别开。
- **ECR 存储**：镜像库生命周期自动只留 10 个镜像；internal 模式的 pull-through 缓存仓库存储也计费（量很小）。
- **CloudWatch Logs**：按写入量与存储计费，`LogRetentionDays`（默认 7）控制保留。

## 拆除清单

用完按顺序拆，全部是占位符命令。前两步（清空 ECR、删栈）之间没有顺序依赖，但清空必须在删栈**之前**——非空镜像库会让删栈失败：

- [ ] 停掉控制进程（`systemctl --user stop sandpipe` / `launchctl unload …`），确认没有 RUNNING 任务（见上节命令）
- [ ] 清空 ECR 镜像库再删除栈（仓库名由 CloudFormation 生成，从 `RepositoryUri` 输出取第一个 `/` 之后的部分；已空时跳过删除那步）：

```sh
REPO=$(aws cloudformation describe-stacks --stack-name sandpipe-ecs-sandbox \
  --query "Stacks[0].Outputs[?OutputKey=='RepositoryUri'].OutputValue" --output text | cut -d/ -f2-)
aws ecr list-images --repository-name "$REPO" --query 'imageIds[*]' --output json > /tmp/ids.json
if grep -q imageDigest /tmp/ids.json; then
  aws ecr batch-delete-image --repository-name "$REPO" --image-ids file:///tmp/ids.json
fi
aws cloudformation delete-stack --stack-name sandpipe-ecs-sandbox
```

- [ ] 删掉 pull-through 缓存仓库（`ecr-public/` 开头那个）：它是 ECR 第一次拉镜像时自动建的，不归栈管，拆栈后要手动删（`aws ecr delete-repository --repository-name <仓库名> --force`）
- [ ] 注销并删除 `sandpipe-*` 任务定义：控制进程策略里没有 `ecs:DeregisterTaskDefinition`，用管理员凭据先注销再删（`delete-task-definitions` 可一次传多个、只接受已注销的）：

```sh
aws ecs list-task-definitions --family-prefix sandpipe- --status ACTIVE
aws ecs deregister-task-definition --task-definition <task-definition-arn>
aws ecs delete-task-definitions --task-definitions <task-definition-arn> [<task-definition-arn>…]
```

- [ ] 摘掉控制进程的角色与实例配置文件：`aws iam detach-role-policy --role-name <role-name> --policy-arn <ControllerPolicyArn 的输出值>`，再按需删角色、实例配置文件（管理员凭据）
- [ ] 删掉为本沙箱自建的私有子网与路由表（用现成 VPC 的话跳过；S3 网关端点的路由会随删栈消失，路由表本身不会）

## 排错

常见报错与原因（报错文案中英对照）：

| 症状 | 原因与处理 |
| --- | --- |
| internal 任务起不来，拉镜像 / 送日志超时 | 端点安全组挡住了（#567）：旧版栈的 `EndpointSecurityGroup` 只放行 internal 任务。重新 deploy 栈让控制进程与 default 任务的 443 入站生效；同 VPC 别的工作负载要走端点就填 `EndpointClientCidr` |
| 「宿主机白名单代理没起来（…；stderr 末尾…）」（"the host allow-list proxy didn't come up (…)"） | 代理只绑 `proxyHost`（缺省取 IMDSv2 的 local-ipv4）且固定 3128 端口（#560）：地址本机绑不上（控制进程在容器里又没用 host 网络）、端口被别的 internal 仓库占用都会报这个。显式填 `proxyHost`、给容器 host 网络，或一台机器只跑一个 internal 仓库 |
| 「ECS 任务 … 在 N 秒内没就绪（…），已停止」（"ECS task … wasn't ready within Ns (…)"） | 执行服务就绪超时（`readyTimeoutS` 默认 300 秒）：镜像拉取慢、端点不通、执行服务挂起、容量不足都会走到这。#1254 起单个就绪请求一直不回时先按单请求超时（离截止剩余与 30 秒取小）断开、按临时错误整个步骤重跑；「建工作目录 … 超时（timed out）」是 mkdir 那一档。先 `aws ecs describe-tasks` 看 `stopCode` / `stoppedReason`，冷启动慢就调大 `readyTimeoutS` |
| 日志出现「[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）」 | `spot: true` 下的正常事件：不算 agent 失败，整步自动重跑（最多 5 次）。重跑前由 checkpoint（旁路 ref `refs/sandpipe/checkpoint/<议题分支>`）把任务里的提交拉回来；第一个会话之后提交 SHA 会变，checkpoint 不能快进时只记警告、不覆盖分支 |
| 门槛命令非 0 退出被当成普通门槛失败 | #569 起自定义 sandbox（含 ECS）下非 0 退出按普通失败处理，不再探测 podman 基础设施故障。退出码 137 / 124 且 stderr 带 `[sandpipe]` 资源行的，按资源超限走（调大 `resources` 或修测试），其余按门槛输出本身排查 |
| `sandpipe doctor` 警告查不了 Fargate vCPU 配额，detail 是 AccessDenied 并点名 `servicequotas:GetServiceQuota` | 控制进程挂的还是旧版栈的策略：#587 起模板的 ControllerPolicy 已带上 `servicequotas:GetServiceQuota`。用最新的 `deploy/aws/ecs-sandbox.yaml` 更新栈（`aws cloudformation deploy …`），权限随 ControllerPolicyArn 生效 |
