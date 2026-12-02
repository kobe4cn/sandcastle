# ECS Fargate 沙箱原型 / ECS Fargate sandbox prototype

用完即弃的原型，回答一个问题：控制进程能不能把一张票的沙箱放进一个 ECS Fargate 任务，并通过它完成隔离型沙箱的五个动作（启动、执行、拷入、拷出、关闭）。不是产品代码。

A throwaway prototype answering one question: can the controller put one ticket's sandbox in an ECS Fargate task and drive the five isolated-sandbox actions (create, exec, copy in, copy out, close) through it. Not product code.

## 做法 / Approach

- 镜像：验收用的 sandcastle 镜像（arm64，1.8 GB）加一个 `exec-server.mjs`，推到 ECR。
- 任务：Fargate ARM64，1 vCPU / 2 GB，默认 VPC 的公有子网，安全组只放行跑测试的那台机器的 IP 访问 7000 端口。
- 执行通道：任务里的小 HTTP 服务，每个任务一个随机令牌；`/exec` 回 NDJSON 流（逐行输出，最后一行是退出码），支持标准输入；`/file` 读写文件。
- 脚本：`setup.sh` 建资源，`measure.sh` 跑一轮并计时，`cleanup.sh` 删资源并核对。

- Image: the acceptance sandcastle image (arm64, 1.8 GB) plus `exec-server.mjs`, pushed to ECR.
- Task: Fargate ARM64, 1 vCPU / 2 GB, the default VPC's public subnet; the security group lets only the test machine's IP reach port 7000.
- Exec channel: a small HTTP server in the task, one random token per task; `/exec` returns an NDJSON stream (line by line, the last line the exit code) with stdin support; `/file` reads and writes files.
- Scripts: `setup.sh` creates resources, `measure.sh` runs and times one round, `cleanup.sh` deletes and verifies.

## 结果（2026-12-02，ap-southeast-2）/ Results

| 项 / Item | 结果 / Result |
|---|---|
| 首次推 1.8 GB 镜像到 ECR / first push | 385 秒（只改最上层时 2 秒）/ 385 s (2 s when only the top layer changes) |
| RunTask → RUNNING | 33–36 秒，7 次；4 个任务同时启动也是 33–36 秒 / 33–36 s over 7 runs; 4 tasks at once also 33–36 s |
| RUNNING → 执行服务可用 / exec ready | 1.5 秒 / 1.5 s |
| 执行 / exec | 标准输入、标准错误、退出码（7）、逐行流式（首行 0.1 秒到达）都对；无令牌 401 / stdin, stderr, exit code (7), line streaming (first line in 0.1 s) all right; no token → 401 |
| 拷入 / 拷出 2 MB git bundle | 1–2 秒，任务里 clone、提交、再打 bundle 拷回成功 / 1–2 s; clone, commit and bundle back inside the task worked |
| StopTask → STOPPED | 38 秒（进程收到 SIGTERM 立即退出；不处理时 69 秒）；关闭可以不等它 / 38 s (process exits on SIGTERM; 69 s without); close needn't wait for it |
| Fargate 配额 / quota | 按需与 Spot 各 30 vCPU，4 槽 × 2 vCPU 够用 / 30 vCPU each for on-demand and Spot; 4 slots × 2 vCPU fits |
| 费用 / cost | 全部约 0.05 美元以内，资源已删光并核对 / under about USD 0.05 in total; all resources deleted and verified |

## 结论 / Conclusions

1. 可行：每票一个任务，启动开销约 35 秒，相对一张票十几分钟到一小时可以忽略，不需要常驻实例池。
2. 执行通道用任务里的执行服务，不用 ECS Exec：ECS Exec 走 SSM 会话，只有交互模式、不回传命令退出码、程序里调用要实现 SSM 的 websocket 协议，而隔离型沙箱接口要求退出码和标准输入。
3. 产品化时控制进程应和任务在同一个 VPC（EC2 上），任务不配公网 IP、安全组只放行控制进程的安全组；本原型为了从本机测才开公网 IP。
4. 令牌经 containerOverrides 环境变量传入，能被有 `ecs:DescribeTasks` 权限的人看到；只用于访问这个任务、任务停了就失效，可接受，但 Claude / GitHub 凭据仍按现有做法经标准输入注入，不进任务环境变量。
5. 镜像 1.8 GB 首次推送慢，产品化时按 Containerfile 内容哈希打标签，不变不推。

1. Feasible: one task per ticket, about 35 s of startup — negligible against a ticket's tens of minutes to an hour; no warm pool needed.
2. Exec channel: an exec server in the task, not ECS Exec: ECS Exec runs over an SSM session, is interactive-only, doesn't return the command's exit code, and needs the SSM websocket protocol implemented to call it from code, while the isolated sandbox interface needs exit codes and stdin.
3. In the product the controller should sit in the same VPC as the tasks (on EC2), tasks get no public IP, and the security group admits only the controller's security group; this prototype used a public IP only to test from a laptop.
4. The token goes in via a containerOverrides env var, visible to anyone with `ecs:DescribeTasks`; it only reaches this task and dies with it, which is acceptable, but Claude / GitHub credentials still go in via stdin as today, never as task env vars.
5. The 1.8 GB image is slow to push the first time; the product should tag by the Containerfile content hash and skip unchanged pushes.
