# 新项目接入检查清单

中文 | [English](onboarding-checklist.md)

从 `onboard` 到放手让 Sandcastle 自动合并，按顺序走；某一步没过就停下修，不要跳。
命令都在目标项目根目录跑；配置放在别处时先 `export SANDCASTLE_PROJECT_DIR=<目录>`。

## 0. 生成配置

- [ ] `sandpipe onboard`，生成 `.sandcastle/`，agent 补全 PROJECT.md
- [ ] 人看一遍 `PROJECT.md`：去掉所有 `<!-- 待补` 标记，命令、目录、约定都和项目实际一致
- [ ] 人看一遍 `sandcastle.config.ts`：
  - `install.onSandboxReady` 在 linux 容器里能装好依赖
  - `isolation.env` 让每个议题用独立的库名或前缀（并行时互不清表）；有外部服务时配上 `cleanup`
    - onboard 已按 `.env.example` / `.env` 里指向本机的变量生成初稿（都没有时按 compose 服务猜键名）：运行时从项目根 `.env` 读、换主机、数据库各自加 `_i<runId>`；核对有没有漏掉的库或中间件、有没有不该进沙箱的
    - config 读项目根的 `.env` / `.env.test` 时，在 `isolation.hostEnvFiles` 里写上，并在宿主机准备好这些文件（通常被 gitignore，新克隆的仓库没有；`sandpipe doctor` 会警告）
    - 有网页界面时，PROJECT.md 要有「浏览器验收」，dev server 要的变量也要在 `isolation.env` 里（用独立的库），写法见 [config 的「浏览器验收」](config.zh-CN.md#浏览器验收)；没有这一节 `sandpipe doctor` 会警告；onboard 拼不全时会把缺的信息列进缺口清单。沙箱镜像不管有没有网页界面都装了浏览器，后来加前端只需补这一节
    - 有网页界面时，把浏览器 e2e 接进合并门槛：装 `@playwright/test`，用 Playwright 配置里的 `webServer` 在门槛内起 dev server，e2e 命令接进 `gate.script`，依赖的服务写进 `gate.services`，步骤见 [config 的「浏览器验收」](config.zh-CN.md#浏览器验收)；没接上时 `sandpipe doctor` 的「浏览器 e2e」一项会提示
  - `gate.script` 就是你愿意据此合并的门槛；有迁移时考虑配 `integrity`
  - 保持 onboard 生成的 `autoMerge: false`、`maxParallel: 1`、`runPolicy: { mode: "enforce", mounts: { mode: "minimal" }, network: { mode: "internal" }, credentials: { allow: { gate: [] }, deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } } }`（挂载收窄、网络隔离——要从宿主机 `.env` 读服务地址的项目网络留 `default`，配置里的注释写了怎么改；gate 的空清单让门槛拿不到 forge token 和 `.env` 的其他键；deny 让 review / re-review 也拿不到 forge token——议题内容由编排器读好注入、代拍板评论由编排器代发，回滚就是删掉 deny；测试要用的键自己加）
- [ ] `cp .sandcastle/.env.example .sandcastle/.env`，填好流水线用的 token（`CLAUDE_CODE_OAUTH_TOKEN`，`claude setup-token` 生成，或 `ANTHROPIC_API_KEY`；GitLab 上还要填 `GITLAB_TOKEN`——个人或项目访问令牌，要 `api` scope、对项目至少 Developer）；流水线只用这里面的 token，与本机 Claude Code 登录无关
- [ ] 跑 `sandpipe doctor --fix` 建镜像（第一次要几分钟）

## 1. doctor 全过

- [ ] `sandpipe doctor --fix`：没有 ✗。⚠ 要逐条看过，确认可以接受

## 2. 补文档（建议）

- [ ] 看 `sandpipe doctor` 的「项目知识」检查。已有项目还没有 `.sandcastle/OPEN-QUESTIONS.md` 的，先跑 `sandpipe onboard --questions-only`
- [ ] 在 Claude Code 里运行 `/fill-project-docs`（早先接入的项目要先跑 `sandpipe update` 才能装上这个 skill）
- [ ] 把术语表和 ADR 推到 main（`baseBranch`），沙箱才读得到；skill 只提交、不推送
- [ ] 这一步是建议：只做涉及事实的议题可以跳过，做需要意图的议题之前要补完

## 3. 门槛基线

- [ ] `sandpipe baseline`：在沙箱里对 `origin/main` 跑一次完整门槛，必须通过
  - 运行期间每 5 分钟打印一次心跳，完整输出实时写在 `.sandcastle/logs/gate-*.log`（开头会打印路径），可以 `tail -f` 跟着看
  - 没过：要么 main 本来就坏，要么 `gate.script` / `isolation` / `install` 在沙箱里不对。修好再跑，不要带着红的基线做议题
  - 通过但提示有偶发失败：记下 `GATE_FLAKY` 列出的文件，先修，或者暂时从门槛里排除
- [ ] 记下这次门槛用了多久（输出里的 `GATE_TIME`），作为之后判断门槛是否变慢的参照

## 4. 金丝雀议题（只开 PR）

- [ ] 开一个几乎不会失败的小议题，比如改一处文案或补一条注释，打上 `Sandcastle` 标签
- [ ] `SANDCASTLE_ONLY=<议题号> sandpipe`
- [ ] 核对：
  - prep 写了 `## Implementation guide`，标签按状态机走（见 docs/config.zh-CN.md 的「标签」）
  - PR 正文有 Review、Gate、用量；改了页面时有验收说明
  - 因为 `autoMerge: false`，PR 留着等人合并，评论写明原因
  - `.sandcastle/logs/` 里没有异常；沙箱、worktree 和测试库都清干净了
- [ ] 人审过后手动合并

## 5. 真实小议题（人工合并）

- [ ] 挑一个真实的小议题（验收标准不超过 3 条），同样用 `SANDCASTLE_ONLY` 跑
- [ ] 人审 PR：改动是否在议题的范围内，测试是否真的覆盖了验收标准，reviewer 的结论你是否同意
- [ ] 如果涉及迁移、页面、跨模块，再各跑一个这种类型的议题
- [ ] 连续几个议题（建议 3 个以上）reviewer 给 merge 时你也都会合，才进下一步

## 6. 放开

- [ ] `sandcastle.config.ts` 去掉 `autoMerge: false`（默认就是自动合并）
- [ ] `maxParallel` 逐步调高；上限看测试依赖的服务（比如数据库连接数）和机器负载
- [ ] 前几轮去掉 `SANDCASTLE_ONLY` 跑全部带标签的议题时，留意：兜底完整测试是否通过，有没有自动开出 `main-broken` / `flaky` 议题
- [ ] 要长时间无人值守运行，配 `maxIdlePolls: Infinity` 并把 `sandpipe run` 交给进程守护——见 [config 的「进程守护」](config.zh-CN.md#进程守护)

多人怎么分议题、改动合到哪个分支——scope、集成分支、谁合进 `main`——见 [团队使用指南](team-guide.zh-CN.md)。

## 改用 ECS 沙箱（可选）

要在自己的 AWS 账号里用 Fargate 任务跑议题、替代本机 Podman 沙箱时，在第 1 步的 `sandpipe doctor` 之前做完这些（见 [ecs-sandbox.zh-CN.md](ecs-sandbox.zh-CN.md)）：

- [ ] 在 AWS 账号里部署 CloudFormation 栈（[部署 CloudFormation 栈](ecs-sandbox.zh-CN.md#部署-cloudformation-栈)）
- [ ] 把栈的 `ControllerPolicyArn` 输出挂到 EC2 实例角色上，`ControllerSecurityGroupId` 挂到实例上
- [ ] `.sandcastle/sandcastle.config.ts` 里配置 `sandbox: await ecsSandbox({ stack: "<栈名>" })`（[项目配置](ecs-sandbox.zh-CN.md#项目配置)）
- [ ] `sandpipe doctor` 的「ECS 沙箱」检查组全绿（[运行与验证](ecs-sandbox.zh-CN.md#运行与验证)）

## 多人协作：集成分支

一批改动要先聚在集成分支上一起验证、再由人合进 `baseBranch` 上线时：

- [ ] 给议题指目标分支：议题上打 `branch:<分支名>` 标签，或配置里写 `branches` 规则（见 [config 的「目标分支」](config.zh-CN.md#目标分支)）
- [ ] `sandpipe run` 照常跑：议题合进集成分支后 Sandcastle 关议题并留言「已合并到 `<分支>`（PR #n），上线需 `sandpipe promote <分支>`」
- [ ] 要上线时跑 `sandpipe promote <分支>`：为集成分支对 `baseBranch` 开 PR（只开不合并），正文列出合入的议题与提交数
- [ ] 人审核 promote 开的 PR 后手动合并——集成分支永远不自动合进 `baseBranch`

## 回退

出问题时把 `autoMerge` 改回 `false`、`maxParallel` 改回 `1`，回到第 4、5 步。
