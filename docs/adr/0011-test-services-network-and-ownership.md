# 测试服务：网络、归属与回收

## 背景

沙箱追赶 S07（#210）要内置 PostgreSQL、Redis 测试服务。决定之前有三个问题没定：沙箱经哪张网络访问服务；服务容器的 podman 参数放在哪；控制进程异常退出、本地状态丢失（ADR 0009）后，怎么认出该回收的资源。

## 决定

- **网络**：服务容器和沙箱接同一张项目级网络，沙箱用 DNS 名（服务名）访问服务。
  - `network.mode: "internal"`：接已有的 `sandpipe-int-<hash>`（没有出网路由）。
  - `default`：声明了服务时，沙箱改接项目自建的普通 bridge 网络 `sandpipe-svc-<hash>`（可以出网、有 DNS），不再用 podman 默认网络。没声明服务时网络完全不变。
  - 声明服务就要用仓库内的 Podman provider（`src/sandbox/podman.ts`）；自定义 `sandbox` 时报配置错误。带 `ecs` 标记的自定义沙箱（ECS，ADR 0015）例外（#543）：服务改为同一任务里的辅助容器，执行容器经共享 localhost 访问，每个议题一套、不建租户。
  - 不用 `host.containers.internal` 或把端口发布到宿主机：会把服务暴露给宿主机和同机其他项目。
- **代码位置**：服务容器的 run 参数、网络和健康检查放 `src/sandbox/services.ts`，和 ADR 0008 一样受保护；SQL、ACL、命名等纯函数放 `src/services.ts`，不受保护。
- **健康检查**：分两步，都要通过。就绪：在服务容器里 `pg_isready` / `redis-cli ping`。可达：在沙箱里用 `node -e` 对服务名和端口做 TCP 连接（模板镜像自带 node）。
- **归属**：
  - 每个议题租户（PG 的库和角色、Redis 的 ACL 用户和键前缀）的名字由仓库哈希、议题号、建租户时的 UTC 时间戳（14 位）和 4 位随机十六进制生成，不能只用议题号。交付 ID 和尝试号要等沙箱建好、`startDelivery` 之后才定，而租户要在建沙箱之前建好（env 要随容器传入），所以租户名再写进交付状态（`DeliveryState.services`），由交付和尝试追溯到租户。main 兜底检查的议题号记 `main`，不写交付状态。
  - 服务容器打 label：`sandpipe.repo`（仓库哈希）、`sandpipe.owner`（`<pid>@<host>`）、`sandpipe.expires`（ISO 时间）、`sandpipe.machine`（`machineId()` 的稳定机器标识，取不到不打；#628）。每个议题独立实例另带 `sandpipe.issue`、`sandpipe.delivery`、`sandpipe.attempt`。
  - 管理员和租户密码只在控制进程内存里，随机生成、长度 ≥ 24、登记脱敏，不落盘。
- **回收**：
  - 交付结束时删租户；创建中途失败按已完成步骤逆序删。
  - 共享服务容器属于一个控制进程，进程正常退出时删掉。异常退出后，下次启动和 `sandpipe gc` 按 label 回收：owner 的租约无效，或者已过 `expires`。租户随容器一起消失，不用逐个删。
  - owner 在别的主机上的容器删不得、也不共用项目网络，报错退出：容器和本机都带 `sandpipe.machine` 时只比它（hostname 变了也算同机、照常回收——macOS 的 hostname 会随网络变，#628），缺一边才退回比 owner 里的 host；报错列出旧 owner 和当前主机名，并说明本机改了主机名、旧进程不在时可以放心手动 `podman rm -f`。
  - 回收只靠 label 和确定性命名，不依赖本地状态。

## 考虑过的方案

- **服务端口发布到宿主机，沙箱经 `host.containers.internal` 访问**：否决。internal 模式下没有到宿主机的路由；端口暴露给同机其他项目。
- **default 模式下让沙箱同时接 podman 默认网络和服务网络**：否决。rootless 默认网络是 pasta，不能和 bridge 网络同时接。
- **把租户密码存进本地状态，方便重启后逐个删租户**：否决。违反「凭据不落盘」；容器随属主进程整体回收已经够用。

## 后果

- 声明服务的项目，default 模式下沙箱的网络从 podman 默认网络换成项目 bridge 网络；出网行为不变。
- 镜像里要有 node（可达检查用）；服务镜像要自带 `pg_isready` / `redis-cli`（官方镜像都有）。
- S12 上云时，服务网络和回收 label 照用；只换执行 provider。ECS 沙箱（ADR 0015）例外（#543）：不用服务网络和回收 label——服务是同任务辅助容器、共享 localhost、每个议题一套、不建租户，任务停止即整体消失。
