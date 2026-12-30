# 团队使用指南

中文 | [English](team-guide.md)

每个团队都会问两个问题：**Sandcastle 处理哪些议题**，以及**这些改动合到哪个分支、最后谁合进 `main`**。这份指南按任务回答这两件事。它只描述现有行为、不新增任何东西；逐字段的参考仍在 [docs/config.zh-CN.md](config.zh-CN.md)——[「目标分支」](config.zh-CN.md#目标分支)一节、可选表里的 [`scope`](config.zh-CN.md#可选) 和 [`protectedPaths`](config.zh-CN.md#可选) 两行、[标签表](config.zh-CN.md#标签)。

## 一、Sandcastle 处理哪些议题

### 进入流水线

一个标签决定一切：由人打上 `Sandcastle`，调度只认这个标签——`ready-for-agent` 不是进入条件。此后流水线照常走：prep 读议题，议题太大、一次实现会话做不完时拆成子议题、每个带实现指引；调度挑依赖已落地的议题；然后实现、评审、门槛、合并。prep 产出两个分流标签：`ready-for-agent` 表示这个议题可以排期，`ready-for-human` 表示要人处理（要拍板、缺信息）。

### 可信：谁的议题能开工

议题的作者满足任一条即视为可信：是 bot、在 `trustedAuthors` 名单里、或对仓库有 admin / write 权限。工作流 bot `github-actions` 例外，默认不可信——任何工作流都能借它的身份转发外部内容；仓库靠工作流开议题并需要自动处理时，把它加进 `trustedAuthors`。其余的要维护者确认：

- 不可信作者的议题没有 `sandcastle:trusted` 就不会被 prep、不会开工——只会打 `needs-triage` 并留一条评论；
- `sandcastle:trusted` 只有由宿主机身份（跑流水线的登录账号）或有 admin / write 权限的人打才生效——agent 打的不算。

### 依赖要先落在正确的分支上

`## Blocked by` 里的议题关闭即算落地。目标是集成分支的议题更严（#601）：被依赖议题的合并提交必须是对应集成分支或 `baseBranch` 的祖先——合在*另一条*集成分支上时，它的改动在这个议题的分支上看不到。这样的议题会打 `sandcastle:stuck`，评论写明依赖合在了哪、本议题目标是什么；跑 `sandpipe promote <分支>` 把它带过来，再去掉 stuck 标签恢复排期。

### 只做某几个议题：`SANDCASTLE_ONLY`

```sh
SANDCASTLE_ONLY=12,15 sandpipe    # 只做 #12 和 #15
```

逗号分隔的议题号，可以带 `#`。指定的议题全部到了人手里（等人合并、stuck 或已关闭）运行才退出。被选议题拆出的子议题自动算进指定范围——prep 会把它们写进父议题的 `## Split into` 清单，清单里的议题（孙议题也算）自动扩大名单，不绕过可信检查和这里的 scope；被选议题拆分后，退出判定看这些子议题，不再看一直开着的父议题。正文 `## Parent` 指向名单内父议题的子议题也算进指定范围（只认一层，不递归），可信检查照旧兜底；Parent 段写着两个不同议题号、或议题号不是安全正整数的不算。

环境变量只是初始值：每个调度轮都会重读配置目录下的 `.sandcastle/only.txt`（#874），改范围不用重启，下一轮生效。文件里写同样的议题号，逗号或换行分隔，`#` 开头的行是注释。文件存在时就整体替换环境变量（不取并集：从文件里删掉的议题，只要环境变量还写着也会继续被领取——所以以文件为准）；文件为空（只有注释或空行也算）表示不限范围，和不设环境变量一样。文件里的名字解析不出来时，上一轮有范围就沿用上一轮的范围，上一轮不限范围就暂停领新议题（在跑的议题照常、不算空转，改好后下一轮恢复），都打一行警告——写坏的名单不会被当成放开。环境变量不套注释规则：`SANDCASTLE_ONLY=#12` 仍是只做 #12。这个文件不提交（onboard / update 会把 `only.txt` 写进 `.sandcastle/.gitignore`）——和 `.env` 一样是本机个人设置。

### 一句话派活：控制台总览页

控制台总览页有一张「一句话派活」卡（#1327）：写一句要做什么，点「预览」看将创建的标题、正文与标签，点「确认派活」才真的建议题；取消或关掉弹窗什么都不创建。创建的票由控制台宿主机的 forge 身份发出，正文末尾固定带一句「由控制台派活创建，待 prep 补全验收标准」，之后照常走 prep → 实现 → 验证 → 评审 → 门槛 → 落地的流水线。指定范围照旧管着它：`only.txt` 里有议题号就把新号追加进去（下一轮即领），不限范围就保持文件不写，范围来自环境变量时在创建之前直接拒绝——派活不会把环境变量的范围悄悄替换成文件。

安全边界（#1326）：只本机监听（127.0.0.1 / localhost）时派活默认启用——接口带着三道门（HttpOnly cookie、同源 Origin 校验、一次性 nonce），浏览器里的 CSRF 与别的页面插手都进不来；远程监听时默认关闭，要在项目配置里显式写 `console.dispatchOnRemote: true` 才打开。每次确认（含被拒的）都在 `.sandcastle/logs/console-actions.jsonl` 里留一行审计（原文一句话在内）。这张票不享受任何放行豁免：`allow-protected` 依旧要人在自己的控制台确认、`human-merge` 等闸门照旧——它就是一张普通票，只是开票的动作从开网页填表变成了一句话。

### 一人一份：`scope`

范围说明*本台*控制进程可以碰哪些带标签的议题。两处可设，命令行优先（[可选表](config.zh-CN.md#可选)的 `scope` 一行）：

```sh
# .sandcastle/.env——每人一份、不提交
SANDCASTLE_SCOPE=assignee:@me
# 或运行时给；命令行优先于 .env
sandpipe run --scope assignee:@me,label:ui
```

- `label:<名>`——只做带这个标签的议题；
- `assignee:<登录名>`，或 `assignee:@me`（本机 `gh` / `glab` 的登录账号，推荐写法）——做指派给这个登录名的议题和没指派的议题（先认领先做；指派给别人的不碰）；
- 多项用逗号分开表示「且」（`assignee:@me,label:ui`）；`assignee:` 最多写一个；
- 范围外的议题不 prep、不评论、不改标签；
- `sandcastle:main-broken` 和 `flaky` 议题是全仓库的——任何范围都可以处理；
- 团队在配置里写 `scope: { required: true }`：没设范围就拒绝启动，漏配本地环境也不会把全仓库的议题都扫走。

### 不想让 Sandcastle 碰某个议题

去掉 `Sandcastle` 标签——流水线只处理带标签的议题——或打 `sandcastle:stuck`：这个议题需要人处理（原因写在评论里），不再排期，去掉标签后恢复。

## 二、改动合到哪个分支、谁合进 `main`

三种模式，从单人到团队。议题的目标分支依次按 `branch:<名>` 标签、`branches` 规则、`baseBranch` 解析；完整顺序和全部字段见[「目标分支」](config.zh-CN.md#目标分支)一节。

### 模式一：单人，直接合进 `main`

```ts
export default defineProject({
  // ……install、isolation、gate 不变……
  autoMerge: true, // 默认值；onboard 先生成 false——见 onboarding-checklist.zh-CN.md
});
```

给议题打 `Sandcastle`；它变成一条落在 `baseBranch` 上的 PR；评审、门槛和 PR 上的检查都通过后 Sandcastle 合并（默认 rebase），平台按 PR 关掉这个议题。`autoMerge: false` 时每条通过的 PR 都留给人合并。

受保护路径是这里唯一的刹车：最终 diff 碰到 `protectedPaths` 规则（`.github/workflows/`、迁移、快照……）的议题绝不自动合并。议题的实现指引要在 `- **Protected**:` 下列出这些文件，并由有写权限的人——宿主机身份或有 admin / write 的人，不能是 agent——打上 `sandcastle:allow-protected`；之后合并放行（[`protectedPaths`](config.zh-CN.md#可选) 一行）。

### 模式二：每人一条集成分支

```ts
export default defineProject({
  // ……
  branches: [
    { assignee: "alice", branch: "feat/alice" },
    { label: "ui", branch: "feat/ui" },
  ],
});
```

或者按议题打 `branch:<名>` 标签——它优先于规则，一个议题上打多个 `branch:` 标签是硬错误。规则按数组顺序匹配、第一个命中生效；`assignee` 和 `label` 都写表示两者都要满足（且）；规则的 `branch` 不能等于 `baseBranch`。

工作分支从集成分支切出、PR 以它为 base 开出；过评审和门槛后 Sandcastle 自动合并进集成分支并自己关议题，留言「merged into `<branch>` (PR #n); run `sandpipe promote <branch>` to go live」（PR 的 base 不是默认分支时，平台不会按 PR 关议题）。集成分支**永远不**自动合进 `baseBranch`。

### 模式三：团队——scope 加集成分支

```ts
export default defineProject({
  // ……
  scope: { required: true },
  branches: [
    { assignee: "alice", branch: "feat/alice" },
    { assignee: "bob", branch: "feat/bob" },
    { label: "ui", branch: "feat/ui" },
  ],
});
```

每人自己在自己的机器上跑流水线（`SANDCASTLE_SCOPE=assignee:@me`），落到自己的集成分支上；跨人的功能单独开一条按 `label` 匹配的分支。运行锁按机器算，机器之间互不拦截——让各台控制进程互不碰议题的是 scope，没指派的议题谁先认领谁做。

### 上线：`sandpipe promote <分支>`

在项目根目录跑。它为集成分支对 `baseBranch` 开**一个 PR**：正文列出这个分支上合进来的议题（议题号、标题、各自的 PR）和相对 `baseBranch` 的提交。**只开不合并**，也不打任何放行标签——由有写权限的人审核后手动合并。同一分支已有 open PR 时只更新正文不重开；分支不存在、相对 `baseBranch` 没有新提交、分支就是 `baseBranch` 本身时报错。

### 集成分支周围发生的事

- **与 `main` 自动同步**——`syncBranches`，默认 `true`：每轮调度把 `baseBranch` 用合并提交合进每条有议题在途的集成分支（是 merge 不是 rebase——已落地的议题不能被改写）。`baseBranch` 上有开着的 `sandcastle:main-broken` 议题时跳过同步。`syncBranches: false` 把合并交还给人。
- **`sandcastle:sync-conflict`**——同步遇到冲突时开一个议题（带 `ready-for-human`、不带 `Sandcastle`，不进自动流水线），写明分支和冲突文件。维护者把 `baseBranch` 合进来、解决冲突、推送后关议题；冲突还在的话下一轮会再开。
- **分支的兜底测试坏了**——集成分支上的完整测试失败会开一个带 `branch:<分支>`、`Sandcastle` 和 `ready-for-agent` 的 `sandcastle:main-broken` 议题：agent 照常修。它开着时，其他要合到这条分支的议题都留成 PR。
- **依赖合在了别的分支**——见第一部分：依赖到达目标分支或 `baseBranch`（比如经 `sandpipe promote`）之前，这个议题停在 `sandcastle:stuck` 上；之后去掉标签即可。

## 谁做什么

| 环节 | Sandcastle 自动做 | 维护者手动做 |
|---|---|---|
| 选议题 | — | 给议题打 `Sandcastle`；给不可信作者打 `sandcastle:trusted` |
| 实现 | prep 拆议题、按依赖排期、实现、评审、门槛 | 处理 `sandcastle:stuck` 的议题——原因在每个议题的评论里 |
| 合并 | 合进议题的目标分支；集成分支绝不自动合进 `baseBranch` | 议题声明了受保护路径时打 `sandcastle:allow-protected` |
| 上线 | 集成分支自动同步 `baseBranch`；关集成分支的议题并留 promote 提示 | 人工审核、合并 promote 开的 PR；处理 `sandcastle:sync-conflict` |
| main 坏了 | 开 `sandcastle:main-broken` / `flaky` 议题并优先处理 main-broken——由 agent 修 | — |
