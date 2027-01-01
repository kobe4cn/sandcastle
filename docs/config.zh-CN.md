# 项目配置：`.sandcastle/sandcastle.config.ts`

中文 | [English](config.md)

`onboard` 按探测结果生成。必填的只有 `install`、`isolation`、`gate`，其余都有默认值。

```ts
import { defineProject, readHostEnv, runHostScript, toContainerHost, withDbSuffix } from "sandpipe";

export default defineProject({
  install: { onSandboxReady: "pnpm install --frozen-lockfile" },
  isolation: {
    // 每个议题独立的测试库或前缀，并行的议题互不清表。runId 是议题号，main 上的兜底检查是 "main"
    // .env 里是 DATABASE_URL=postgres://test@localhost/shop_test，进沙箱的是 postgres://test@host.containers.internal/shop_test_i<runId>
    env: (runId) => ({
      DATABASE_URL: withDbSuffix(toContainerHost(readHostEnv(".env").DATABASE_URL ?? "postgres://test@localhost/shop_test"), `_i${runId}`),
    }),
    // 关沙箱后在宿主机上回收这个议题的资源（删库等）。失败只记日志
    cleanup: async (runId) => {
      await runHostScript("node", ["scripts/drop-test-db.js", `_i${runId}`], `#${runId} 回收失败`);
    },
  },
  gate: {
    script: ({ baseRef }) => "pnpm typecheck && pnpm lint && pnpm test",
    testFile: /test\/\S+\.test\.ts/,
    typecheck: "pnpm typecheck",
  },
});
```

`import "sandpipe"` 不需要项目里装这个包，运行时会指向你装的 `sandpipe`。

## 必填

| 字段 | 说明 |
|---|---|
| `install.onSandboxReady` | 沙箱建好后装依赖的命令（在 linux 容器里跑） |
| `install.copyToWorktree` | 可选。从宿主机拷进 worktree 的路径，省掉从头安装 |
| `install.cache` | 可选。`{ paths: [...] }` 打开依赖缓存：列出的路径不再从宿主机拷进 worktree（只缓存容器里装出来的 linux 包），按 linux 缓存键从用户缓存目录恢复、装成功后存回——只从可信的 worktree 存（装之前缓存路径都不存在、没有领先主干的提交、工作区干净），议题分支的安装脚本污染不了缓存。删掉缓存目录或去掉这项配置就回到冷启动 |
| `isolation.env(runId)` | 进沙箱的环境变量：独立的测试库、key 前缀等 |
| `isolation.cleanup(runId)` | 可选。关沙箱后回收这个议题的测试资源 |
| `isolation.hostEnvFiles` | 可选。config 从宿主机读的 env 文件（相对项目根，比如 `[".env", ".env.test"]`），`sandpipe doctor` 检查它们存在，缺了警告。不写时 doctor 扫 config 源码里引号包着的 `.env` / `.env.*` 路径（不算 `.sandcastle/` 下的和 `*.example` / `*.sample`） |
| `isolation.services` | 可选。声明测试服务（S07、ADR 0011）：`postgres` / `redis`，各自 `{ image?, mode?, envKey? }`（`redis` 多一个 `prefixKey?`）。默认值：`docker.io/library/postgres:17-alpine` / `docker.io/library/redis:7-alpine`（完整镜像名——Ubuntu 自带的 Podman 没配 `unqualified-search-registries`，短名起不来；用户自己配的 `image` 原样使用）、`mode: "shared"`、`envKey` `DATABASE_URL` / `REDIS_URL`、`prefixKey` `REDIS_PREFIX`。两种实例模式，可按服务混用（比如 postgres 用 `perTicket`、redis 用 `shared`）：`shared`（默认）启动时起一套共享服务容器、全项目共用（default 网络模式下沙箱改接 `sandpipe-svc-*` 项目网络），控制进程退出时删掉，租户靠名字隔离；`perTicket` 每个议题单独起一个容器（名字 `sandpipe-svc-<仓库哈希>-<服务>-<租户名>`，沙箱用容器名访问）、交付结束整个 `podman rm -f`——隔离更强（别的议题连容器都看不到），但起得慢（就绪轮询每个议题各等一次）。两种模式下每次 build / rebase / main 兜底检查都在建沙箱前给每个声明的服务建一个新租户（postgres 同名库加 LOGIN 角色、redis 同名 ACL 用户加键前缀，名字 `sp_<仓库哈希>_<议题号>_<UTC 时间戳>_<4 位 hex>`，密码随机、只存内存、登记脱敏），连接串并进沙箱 env——项目 `isolation.env(runId)` 的值后并、优先，项目可覆盖（perTicket 租户的 host 是容器名）；租户名记进本地交付状态的 `services` 字段（main 兜底检查不写，rebase 是追加），交付结束时删掉（单个失败只警告）——shared 的残留随共享容器在进程退出时消失，perTicket 没删掉的容器按 `sandpipe.expires`（单个议题时长 + 1 小时）由下次启动和 `sandpipe gc` 回收。两点要留意：连接串在容器级 env 里，同一个容器里的会话都看得到——本议题接受这一点，每个租户只能访问自己议题的数据；生成的键名和 `.sandcastle/.env` 里的键重名时受 `runPolicy.credentials` 允许清单管（当前阶段没放行会被清成空串），不在凭据全集里的键不受管。ECS 沙箱下是另一套（ADR 0011 的 ECS 例外，#543/#544）：每个服务是议题自己任务里的一个辅助容器，和沙箱共享任务的 localhost——env 键照旧来自 `envKey` / `prefixKey`，连接串是 `postgres://postgres@localhost:5432/postgres`（trust 认证、无密码）和 `redis://localhost:6379`（固定加 `sp:` 前缀）；`image` 照样覆盖辅助容器镜像，`mode` 则不起作用（每个任务本来就有自己的一套——没有共享容器、没有租户、没有要清理的东西）。未知字段、非法 `mode`、空的 `image` / `envKey`、配了非 ECS 的自定义 `sandbox` 又声明服务、`ecsSandbox` 用自带的 `taskDefinition` 跑又声明服务（辅助容器注入不进它）都是带字段路径的配置错误 |
| `gate.script({ baseRef })` | 合并门槛，在沙箱里用 `sh -c` 跑，退出码 0 算通过 |
| `gate.testFile` | 测试文件路径的正则，用来从门槛输出里认出失败的文件 |
| `gate.typecheck` | 等人审的 PR rebase 之后只跑这条命令 |
| `gate.services` | 可选。门槛依赖的服务，`[{ name, host, port }]`（比如 `[{ name: "postgres", host: "localhost", port: 5432 }]`）。`sandpipe run` 启动时逐个用 TCP 连一次，有连不上的就报错退出，写明服务名和 `host:port`；`sandpipe doctor` 每个服务输出一行 ok / fail。`host` 写宿主机能直连的地址 |

缺 `install`、`install` 不是对象、或 `install.onSandboxReady` 不是字符串时，加载配置就报错（`sandpipe run` / `sandpipe doctor` 都会点出字段）。

门槛脚本的输出约定（可选，用来按依赖选测试、识别偶发失败）：

- 输出一行 `GATE_TIER: selected …`，表示只跑了按依赖选出的测试；没有这一行就算完整测试。
- 环境变量 `GATE_FULL=1` 时必须跑完整测试（`baseline`、main 上的兜底检查和 PR 验收门槛会设）。
- 失败的文件单独重跑后通过时，输出 `GATE_FLAKY`。它前面列出重跑过的文件，后面是第一次失败的摘要。流水线会为这些文件开 `flaky` 议题。PR 验收门槛同用这套约定：退出码非 0（重跑后仍失败）验收结论判打回；退出码 0 且带 `GATE_FLAKY` 时重跑才过的文件记进验收报告（验收来源不开 `flaky` 议题）、PR 照常通过。
- 门槛依赖的服务连不上时（退出码非 0，且输出某一行命中 `ECONNREFUSED`、`getaddrinfo ENOTFOUND` / `EAI_AGAIN`、`Cannot connect to the Docker daemon` / `Cannot connect to Podman`），终端打出那一行，不开 fix 会话、不算失败，稍后整步重跑；重试用完仍连不上就打 stuck，评论写明那一行。项目自己的连接类报错用可选的 `gate.envErrorPattern`（正则，比如 `/MongoServerSelectionError/`）追加。`No test files found` 和普通的断言失败不算。测试运行器的通过行（`✓` / `√` / `PASSED` / `--- PASS` / `ok …`）不参与匹配，`envErrorPattern` 也一样。输出里有测试运行器的失败报告（vitest 的 `⎯ Failed Tests N ⎯` / `⎯ Failed Suites N ⎯`、jest 的 `Summary of all failing tests`、pytest 的 `= FAILURES =` / `= ERRORS =`、go 的 `--- FAIL`）时只看第一个报告之后的文字——被测代码在报告之前打的连接报错日志不代表服务连不上。
- 门槛命令因内存 / PID / 单条命令时长超限终止时（stderr 带 `[sandpipe]` 且含 `runPolicy.resources.` / `runPolicy.timeouts.` 的那一行，比如 137 + 资源行、124 + commandS 超时行），不开 fix 会话、不算门槛失败，议题直接打 stuck，评论写明超限的那一行；fix 之后的第二次门槛走同一条路。调大 `runPolicy` 里对应的限额、去掉 stuck 标签后重跑即可。
- 输出按纯文本逐行解析，ANSI 转义码会被去掉。门槛默认设了 `NO_COLOR=1` / `FORCE_COLOR=0`，想要颜色就在 `gate.env` 里设 `NO_COLOR: ""`；门槛脚本自己 grep 失败行时不要依赖颜色码。`gate.env` 里不要写平台 token 键（`GH_TOKEN`、`GITHUB_TOKEN`、`GITLAB_TOKEN` 等）：PR 验收的门槛不带平台 token，这些键会被剔除并对非空的键打一行警告；普通门槛不受影响。

## 隔离辅助函数

`sandpipe` 导出，给 `isolation.env` / `cleanup` 用。config 在宿主机上被加载，它们都跑在宿主机，相对路径按项目根算。

| 函数 | 做什么 |
|---|---|
| `readHostEnv(files, projectRoot?)` | 读宿主机上的一个或多个 env 文件（比如 `[".env", ".env.test"]`）并合并，后面的覆盖前面的。不存在的文件跳过，不报错 |
| `toContainerHost(value)` | 把 `localhost` / `127.0.0.1` 换成 `host.containers.internal`，沙箱才连得上宿主机上的服务 |
| `withDbSuffix(url, suffix)` | 给库名或前缀加后缀（比如 `` `_i${runId}` ``）。保留 query（`?authSource=admin`）和结尾的 `/`；不含 `://` 的值直接拼接。URL 没有库名时抛错，不让测试打到开发库 |
| `runHostScript(command, args, label)` | 在宿主机上跑回收脚本。成功返回 stdout；失败打一行警告（`label` 加 stderr 前 500 字）并返回 `undefined`，从不抛错 |

## 浏览器验收

有网页界面的项目，PROJECT.md 写了「浏览器验收」一节，改了页面的议题才会在 implement 之后、review 之前开一次 verify 会话，在沙箱里起 dev server、用浏览器点一遍改过的页面；没有这一节（只有 HTML 注释也算没有），改页面的议题只能留 PR 给人看；探测到网页界面或配了 `browser.pagePaths` 时，`sandpipe run` 启动时和 `sandpipe doctor` 都会警告。配了这一节，改了页面的议题（diff 命中 `browser.pagePaths`、有 `.browser-check/`、或 reviewer 的 `browser-check` 是 `done` / `missing`）要自动合并还得满足：至少一张截图；`RESULT.md` 存在、列表 / 表格行里没有 ❌ / ⚠、引用的截图文件都在；reviewer 的 `browser-check` 是 `done`（reviewer 要自己看截图、对照议题的 Browser check 逐条给出 `<browser-verdict>`，逐条全 ✅ 且与 `RESULT.md` 一致才给 `done`），且 reviewer 的逐条 `browser-verdict` 存在、没有 ❌ / ❓ 行（给了 `done` 却没有逐条结论、或有这样的行，即使 `RESULT.md` 全 ✅ 也挡）。缺哪条就留 PR，终端和 PR 评论逐条写出来。验收在 verify 会话结束时记下当时的提交：之后 revise / fix 改了命中 `browser.pagePaths` 的文件（从那个提交到 HEAD 的 diff），截图已过期，留 PR；恢复路径（没记提交）或取不到这段 diff 时也按过期处理。rebase 补救里 agent 解冲突改到了页面（冲突文件加上新出现在 diff 里的文件）时不 push、留 PR。改动没碰页面时旧的验收照常有效。不会自动重做浏览器验收，由人重新验收。改了页面但议题的实现指引里没有 `- **Browser check**` 一项时，PR 的 Browser check 一节和一条 PR 评论会提示补 prep 规则。PR 的 Browser check 一节先写评审结论（reviewer 的 `<browser-verdict>`，没给时写明），再写 implement 自评（`RESULT.md`）。verify 会话还会把议题里 Browser check 的关键步骤沉淀成 Playwright 测试提交到仓库：等待页面稳定（等元素可见或可交互、等网络空闲或等具体响应、web-first 断言），不用 `waitForTimeout` / sleep 固定延时；测试放哪、怎么单跑按「浏览器验收」一节写的来（模板注释里提示要写 e2e 目录和单跑命令）。review 把「改了页面却没提交对应的测试」「测试里用固定延时代替等待」列为要修的问题，打回 implementer。项目接没接浏览器 e2e 的判断：「浏览器验收」一节写了 e2e 目录和单跑命令、或仓库里已有 e2e 测试才算接了；两条都不满足时 verify 跳过沉淀（不装依赖、不建 e2e 配置，浏览器验收照旧做，`RESULT.md` 末尾写一行「本项目没接浏览器 e2e，未沉淀测试」），review 按同样条件跳过核对、不因缺测试打回。

onboard 生成的 Containerfile 不管有没有网页界面都装好 playwright-cli 和 Chromium。onboard 会先读项目已有的验收资料（README、测试说明、旧的 `.sandcastle` 提示词、`scripts/` 里建验收数据的脚本），能拼出下面四步就写这一节，拼不全就把缺的信息（dev server 启动命令与端口、验收数据怎么建、登录方式与账号、dev server 要的变量）列进缺口清单。后端项目加了前端：在 PROJECT.md 加浏览器验收一节（照下面的示例），并配 `browser.pagePaths`（见「可选」），沙箱已经装好浏览器。

- **dev server 要的变量放进 `isolation.env`**：dev server 在沙箱里读的变量（数据库、会话密钥、对象存储等）都要出现在 `isolation.env` 的返回值里，少一个就起不来。用上一节的 `readHostEnv` 从宿主机 env 文件读出来，指向本机服务的值过一遍 `toContainerHost`。
- **用独立的库**：和测试一样，库名用 `withDbSuffix` 加上 `` `_i${runId}` `` 后缀，验收数据不会碰到开发库，也不会和并行的议题互相清表（写法见开头的示例）。
- **验收数据**：在 PROJECT.md 这一节第一步写建数据的命令（种子脚本、建账号）；给人验收时的固定准备步骤写在 `acceptancePrep`（见「可选」）。
- **写法**：按「准备数据、后台起服务并等它能访问、登录、查日志」四步写清命令、端口和账号。拿不准沙箱里能不能起来就先不写，doctor 会一直提示。

示例（命令、端口、账号换成项目自己的）：

```markdown
## 浏览器验收

1. 准备：`pnpm db:seed`（建 `admin@example.com` / `password` 账号）。
2. 起服务：`pnpm dev --port 3000 > /tmp/dev.log 2>&1 &`，等 `curl -s -o /dev/null http://localhost:3000/login` 成功。
3. 登录：`playwright-cli open http://localhost:3000/login`，用上面的账号登录，地址离开 `/login` 才算登录成功。
4. 查错时 `grep -n -i error /tmp/dev.log`。
```

项目有 Playwright e2e（onboard 探测到根目录的 `playwright.config.{ts,js,mjs,cjs}`，或 package.json 有 `test:e2e` / `e2e` script）时，onboard 把 e2e 命令接在 `gate.script` 末尾由合并门槛跑：改坏了页面、即使 diff 没命中 `browser.pagePaths`，也会被门槛拦下。Playwright 的基准截图目录（`-snapshots/`）同时默认进 `protectedPaths`——更新基准的议题只能留 PR 由人确认，不自动合并。已有的 e2e 没被探测到时（命令不叫 `test:e2e` / `e2e`、根目录也没有 playwright 配置文件），把 e2e 命令手动接在 `gate.script` 末尾即可，依赖装 `@playwright/test`（devDependency）。项目有页面但门槛没跑 e2e 时，onboard 的探测摘要和 `sandpipe doctor` 的「浏览器 e2e」一项都会提示怎么接；`sandpipe run` 启动时也会打出一行 `⚠` 警告，控制台（`sandpipe ui`）总览页顶部有一条横幅，和 doctor 是同一套判定、同一句话。这几处只是提醒，不是 enforce 模式的确认项或豁免项；门槛跑了 e2e、没有页面或 `gate.script` 抛错时不出现（横幅也不出）。门槛里跑 e2e 要注意：

- dev server 由 Playwright 配置里的 `webServer` 在门槛内自己起；`gate.services` 只在宿主机做 TCP 预检，不负责起服务。e2e 依赖的服务（数据库等）写进 `gate.services`，沙箱里要能访问到：指向本机服务的值在 `isolation.env` 里过一遍 `toContainerHost`（见上面的「隔离辅助函数」）。
- 沙箱镜像装了 Chromium（`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`）但没有 `@playwright/test`；版本不匹配时在 `install.onSandboxReady` 里加跑 `playwright install chromium`。
- 失败 spec 的路径要能被 `gate.testFile` 的正则认出来，fix 和偶发失败重跑才用得上（node 的默认 `\S+\.(test|spec)\.[cm]?[jt]sx?` 已盖住 `e2e/xxx.spec.ts`）。
- 不要把 e2e 加进 `gate.typecheck`（它只在 rebase 留 PR 时跑）。

## PROJECT.md 的「安全与部署」节

PROJECT.md 的「安全与部署」是可选节（英文项目写 `## Security & deployment`，两套标题都认、节名固定）：写本项目处理不可信输入的约定（哪些输入不可信、要挡住的输入类别）、部署形态、哪些改动要用生产模式实测。没有这些约定就不写这一节——缺节不报错，流水线照常跑；onboard 时拿不准的约定写进缺口清单，不代编。

这一节注入 prep 和 implement 两个阶段的提示词：prep 拆议题时把「要挡住的输入类别」这类约定带给探索的子代理，涉及不可信输入的议题会把要挡的输入类别写进验收标准；implement 写代码时按这一节的约定处理不可信输入。

## 可选

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoMerge` | `true` | `false` 时全部通过的议题也只留 PR 等人合并（onboard 生成 `false`，见 onboarding-checklist.zh-CN.md） |
| `mergeRequires` | `{ checks: "all", timeoutMinutes: 30 }` | 自动合并除了门槛还要等什么：`checks` 取 `"all"`（PR 上的检查全部通过）、`"required"`（只看必需检查）或 `"none"`（只看门槛，给 CI 不可靠的项目用）。PR 上没有检查时不阻塞合并；`"required"` 有一个例外：读得到目标分支的分支保护必需检查名单时（GitHub，forge 的 `requiredCheckNames`），名单里在 PR 上还没出现的检查算「未完成」继续等，一直等到它出现并结束，超时留 PR 的评论里列出还没出现的那些。读不到保护规则（目标分支没开保护、token 没权限）或 forge 读不了名单（GitLab、自定义 forge）时按原规则判断——只看 PR 上已出现的必需检查，没有就不阻塞——并在终端打一行提示（每次运行只打一次）。已知缺口：用 rulesets 配的必需检查不在名单里，这类检查仍只按 PR 上已出现的判断。有检查失败、或等了 `timeoutMinutes` 分钟还没跑完时留 PR（`sandcastle:pr-open`），评论列出是哪些检查。因检查失败留 PR 时，`.sandcastle/logs/events.jsonl` 里的这条失败事件也带上失败的检查名（`checks`，清洗过、最多 10 个）；超时等其他原因留 PR 的事件不带。合并被分支保护挡回而必需检查还没结束时（`"required"`，#1426）不直接留 PR：回到等检查（照旧不占空位），和第一次等待共用同一个 `timeoutMinutes` 期限，等到都通过再合并；到了期限还没跑完按超时留 PR，等的过程里有检查失败按检查失败留 PR。必需检查都结束了仍被挡（缺审批等）、或读不到名单且 PR 上一个必需检查都没有时，照旧按分支保护留 PR。控制台总览页会看这件事近期的比例：最近 20 个流水线 PR（控制器合并的 PR 加上因检查失败留下的 PR）里，门槛过了、CI 却挂了的达到 20% 且至少 2 个时，总览页提示「门槛和 CI 可能不一致」、建议跑 `sandpipe doctor` 核对——只提醒，不影响合并。等的时候这个议题不占实现的空位 |
| `language` | `"zh"` | issue、PR、评论用的语言，`"zh"` 或 `"en"`：脚本写的固定文字（PR 正文、评论、自动开的议题）和 agent 写的内容都跟着变，验收说明的三个小标题也按语言检查。终端输出也跟着变（设 `SANDPIPE_LANG=zh\|en` 可以单独指定；没有项目配置时看 `LANG`）。提交信息的语言看 PROJECT.md「提交」一节。onboard 取 `--lang`，没给时按最近的提交信息判断，提交少于 5 条时按项目文档的主要语言（PROJECT.md 草稿会注明是推断的） |
| `maxParallel` | 2 | 同时实现的议题数，上限看测试依赖的服务和机器负载。资源参考：默认按每槽 2 CPU、4 GiB 内存估（#475 实测：本仓库一个议题的沙箱峰值约 3.8 CPU、0.5 GiB；测试并行吃满机器的项目单个沙箱可持续 6 CPU、峰值 6 GiB），这类项目在 `runPolicy.resources` 写实际用量，doctor 按它估；门槛单独排队但同时只跑一个、另占一个槽（共 `maxParallel + 1` 个），再留 1 CPU、2 GiB 给控制进程；macOS 上按 Podman 虚拟机的大小算，约配 `(maxParallel + 1) × 2 + 1` 个 CPU、`(maxParallel + 1) × 4 + 2` GiB 内存（`podman machine set --cpus N --memory M`，M 的单位是 MiB，即 GiB × 1024）；同一台机器跑多个控制进程（ADR 0014）或其他项目时，`maxParallel` 按所有槽位的总数算。`sandpipe doctor` 的「机器资源」会按机器配置提示建议值 |
| `remote` / `baseBranch` | `origin` / `main` | |
| `branches` | `[]` | 把议题映射到集成分支的目标分支规则，见「目标分支」一节 |
| `syncBranches` | `true` | 每轮调度自动把「有在做议题」的集成分支用合并提交同步到最新 `baseBranch`，见「目标分支」一节 |
| `forge` | `githubForge()` | 流水线对接托管平台的 forge。远端是 GitLab 时 onboard 生成 `gitlabForge()`：`.env` 里的 token 是 `GITLAB_TOKEN`——个人或项目访问令牌，要 `api` scope、对项目至少 Developer；要用另一个用户的 token 或 project access token，不能和宿主机 `glab` 同一账号（doctor 会查），并把 `agentLogin` 配成该 token 的用户名 |
| `agentApp` | 无 | 沙箱里的 agent 用的 GitHub App，替代 `.env` 的 `GH_TOKEN`：`{ appId, installationId, privateKeyPath, botLogin }`——缺字段或类型不对算配置错误；`privateKeyPath` 是宿主机路径（开头 `~` 展开成 home）。配了之后，宿主机用 App 私钥签出只限本仓库的安装 token，每个 agent 会话（Claude 档案和第三方档案都算）在 prompt 前面从 stdin 拿新签的一个：私钥和签出的 token 都不进容器，容器 env 里 `GH_TOKEN` 清空，`.env` 里残留的旧值进不了会话。不配时行为不变：照用 `.env` 的 `GH_TOKEN` |
| `agentLogin` | `agentApp.botLogin` | agent 在平台上的登录名，统一转小写：不写时取 `agentApp.botLogin`；GitLab 没有 App，单独配它。没配或和 token 查到的登录名对不上时 doctor 会警告，并给出要填的值 |
| `artifacts.s3` | 无 | 验收产物在本地目录之外的 S3 镜像：`{ bucket, prefix?, region? }`——`bucket` 必填非空，`prefix` / `region` 可选（`prefix` 首尾的 `/` 拼地址时去掉），形状不对算配置错误（报 `artifacts.s3.<字段>`）。配了之后本地目录仍是工作副本：浏览器验收写完清单，编排器就在宿主机用 `aws s3 sync` 把 `.sandcastle/artifacts/<议题>/<交付>/<尝试>/` 整目录上传（不引 AWS SDK，aws 凭据只留在宿主机；上传失败只告警，不影响验收和合并）；恢复 `sandcastle:merging` 时本地目录没了而桶里还在，先下载回本地再照常做清单的 sha256 校验；只读命令也一样：`sandpipe inspect` 的产物清单校验和 `sandpipe report` 建索引——本地目录或清单缺失先补下载（尽力读项目配置，读不到就跳过），下载失败只告警、照旧报校验失败；`sandpipe report` 不传议题号会列整个桶并全部拉回。清理照旧只删本地，S3 上的过期副本交给桶的生命周期规则；`sandpipe doctor` 配了它时检查 `aws` 命令可用、能列出桶。不配时行为完全不变（一次 aws 命令也不跑） |
| `preview` | 无 | 动态预览（S11d，#285）：`{ port, command?, ttlMinutes? }`。`port` 是应用在沙箱里监听的端口（必须监听 `0.0.0.0`，网关从另一个容器连过来）；`command` 可选，`sandpipe preview` 时在沙箱里后台起应用（输出写沙箱的 `/tmp/sandpipe-preview.log`），不配就要求应用已经在跑；`ttlMinutes` 是 token 有效期，默认 60、最多 1440。形状不对算配置错误（报 `preview.<字段>`）。不配时 `sandpipe preview` 报错，其余行为不变。ECS 沙箱下没有网关也不带 token（#546）：`sandpipe preview` 按 `sandpipe.issue` 标签反查本仓库这个议题正在跑的任务，配了 `command` 时经执行服务在任务里后台起应用（输出写任务的 `/tmp/sandpipe-preview.log`，不配就要求应用已经在跑，#553），再等任务私有 IP 上的端口连通（TCP，60 秒）后直接打印 `http://<私有 IP>:<端口>`——地址只在 VPC 内可达，`preview` 要在控制进程那台机器上跑；起命令要读 `create` 写下的令牌文件（`${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens/`），所以要在建任务的那台机器、同一个用户下跑（CLI 起的命令能拿到按 `isolation.services` 推出的服务连接变量——`DATABASE_URL`、`REDIS_URL`、`REDIS_PREFIX` 等，与 implement 阶段沙箱同值——但拿不到 `.env` 与 `isolation.env(runId)` 的变量：项目在 `isolation.env` 里改写连接串时，预览拿到的仍是默认服务值，#565）；`--close` 打印一句说明正常返回（没有网关可关，任务停止后地址自然失效）。 |
| `mergeMethod` | `rebase` | |
| `mainCheckEvery` | 4 | 按依赖选测试的议题每合并几个，对 main 跑一次完整测试 |
| `implementMaxSessions` | 3 | 一个议题最多开几次全新的 implement 会话 |
| `reviseMax` | 2 | reviewer 最多打回几次 |
| `verifyMax` | 2 | verify（浏览器验收）会话不通过时最多 revise 几轮——RESULT.md 里有 ❌ / ⚠ / 「未验」的项，或会话没输出 VERIFIED；与 `reviseMax` 分开计数。轮数用完仍不通过时照常开 PR，由浏览器验收门槛留给人 |
| `contextBudget` | 150000 | 单个会话的上下文预算（token） |
| `agentIdleTimeoutS` | 2400 | agent 多久没输出算卡死 |
| `pollIntervalMs` / `maxIdlePolls` | 10 分钟 / 12 | 调度间隔；连续空转多少次后结束。`Infinity` 表示一直运行（不空闲退出）——守护进程下用它：systemd / launchd 停服务时发 SIGTERM，和 Ctrl-C 一样收尾，退出码 143。调度轮撞上 forge 临时错误（如 HTTP 504）重试用完后本轮跳过、等一个调度间隔再试（不计入空转），连续 3 轮（`src/lifecycle.ts` 的 `SCHEDULE_FAIL_MAX`）都这样才结束运行，`Infinity` 一直运行模式下也生效；一轮含约 21 分钟的重试等待，3 轮至少一个多小时。设了 `SANDCASTLE_ONLY` 时空转不提前结束：指定的议题还有能自己往下走的（等 CI、等 blocker、等 main 修好）就照常计空转，全部等人合并（逐个写明 PR 号）、stuck 或已关闭才立即结束（`src/lifecycle.ts` 的 `onlyStop`）；被选议题拆出的子议题自动算进指定范围——prep 写进父议题 `## Split into` 清单的议题，孙议题也算（`src/guide.ts` 的 `expandOnly`）——被选议题拆分后，退出判定看这些子议题，不再看一直开着的父议题。正文 `## Parent` 指向名单内父议题的子议题也算进指定范围（`src/only-scope.ts` 的 `inOnlyScope`，只认一层不递归），可信作者过滤照旧兜底；Parent 段写着两个不同议题号、或议题号不是安全正整数的不算。环境变量只是初始值：每轮重读配置目录下的 `.sandcastle/only.txt`（逗号或换行分隔，`#` 开头的行是注释，空文件表示不限范围），文件存在时整体替换环境变量，改范围不用重启、下一轮生效（`src/main.ts` 的 `reloadOnly`）；文件写了却解析不出时，上一轮有范围就沿用，上一轮不限范围就暂停领新议题（不放开）。改文件请用原子写（先写临时文件再 `mv` 过去，如 `printf "12\n13\n" > .sandcastle/only.txt.tmp && mv .sandcastle/only.txt.tmp .sandcastle/only.txt`）：直接覆盖写时某一轮可能正好读到截断瞬间的空内容，被当成不限范围。控制台设置页（`#/settings`）可以直接改这个文件（#1058）：勾选要做的议题保存即原子写（`src/only-scope.ts` 的 `writeOnlyAtomic`），手写 `#` 注释行原样保留，只收当前开着的议题号，不用手工 `mv`；原本是符号链接的 only.txt 从控制台保存后会变成普通文件（临时文件先独占创建、不跟着链接写，再改名过去） |
| `preflight.minFreeGb` | 5 | 磁盘预检的阈值：工作目录和容器存储（podman 的 GraphRoot）的最低剩余空间（GB）。`sandpipe doctor` 各查一行：够 ✓ 写剩余；低于阈值 ✗ 写剩余 / 阈值，fix 给清理命令（`podman image prune`、`podman system prune`、`git worktree prune`）；量不到只 ⚠（比如 macOS 的 podman machine 下 GraphRoot 在虚拟机里，宿主机上量不到）。配置里自定义了 `sandbox` 时不查容器存储。`sandpipe run` 每轮也查，不够时暂停开新会话 |
| `spendLimit.ticketTokens` | 不限 | 单个议题花费上限（token）：开每个会话之前（implement、review、rebase、re-review、prep 都算）把 `usage.jsonl` 里这个议题的全部记录折算成 token 求和——每条记录有 `models`（各模型合计，含子代理）就取它，没有取主行；输入、缓存写、缓存读、输出四项相加（缓存读往往比其他几项大一个数量级，上限要按这个口径设），撞限额的 `limited` 记录、第三方档案的记录同样计入，跨运行、重启后照旧有效。已用 ≥ 上限就不开这个会话：议题打 `sandcastle:stuck`，评论写明已用多少、上限多少，提示先调大上限再去掉标签（不调大的话，去掉标签后下一个会话会马上再次停下）；会话中途超出不打断，下一个会话才停；`sandpipe doctor` 显示上限和今日已用 |
| `spendLimit.dayTokens` | 不限 | 当天合计上限（token）：按运行机器的本地日期，把 `usage.jsonl` 里当天的全部记录（全部议题、全部阶段，口径同 `spendLimit.ticketTokens`）求和。已用 ≥ 上限就不再开新会话——主循环预检暂停本轮调度（不打 stuck；终端写明当天已用、上限和恢复时间），等下一个会话的议题占着空位等到 0 点；正在跑的会话不被打断，做完为止。prep 也不在持着宿主机锁时睡到 0 点：超限时本轮剩余的 prep 跳过。本地 0 点后自动恢复（按日历算下一个本地 0 点，不用 +24h，夏令时切换日也准）；`sandpipe doctor` 显示上限和今日已用 |
| `labels` | 见下 | 改标签名：下表每个默认名都有对应键，如 `labels.humanMerge` 改 `sandcastle:human-merge`（这个标签的用法见下表） |
| `sandbox(env)` | podman | 换沙箱实现（`@ai-hero/sandcastle` 的 SandboxProvider）。`env` 要原样传进容器：里面把 Claude 凭据清空，别家档案的会话才读不到 |
| `sandbox: await daytonaSandbox(opts?)` | 无 | 托管沙箱 Daytona（S13，#216）：`import { daytonaSandbox } from "sandpipe"`，`@daytona/sdk`（0.x）要和 sandpipe 装在一起（`pnpm dlx --package sandpipe --package @daytona/sdk@^0.234 sandpipe run`，或 `pnpm add -D sandpipe @daytona/sdk@^0.234` 后 `pnpm exec sandpipe`；只在项目里装 SDK、直接 `pnpm dlx sandpipe` 是找不到的）。默认用 `.sandcastle/Containerfile` 在 Daytona 上构建镜像（`opts.image` 可给现成镜像，`opts.containerfile` 换路径）；密钥只在宿主机读：环境变量 `DAYTONA_API_KEY` 或 `~/.config/sandpipe/daytona.env`（`opts.apiKeyFile`），不进 `.sandcastle/.env`、不进沙箱。每个沙箱带仓库和本次运行的标签，run 拿到运行锁后先删本仓库上次运行留下的远端沙箱（宿主机崩溃或断网时防止旧会话和新会话并行）；闲置 `opts.autoStopMinutes`（默认 30）分钟由 Daytona 停掉兜底。会话沙箱还带议题标签（`sandpipe.issue`），交付已结束的沙箱由 `sandpipe gc` 回收。没提交的产出（验收说明、浏览器验收产物）关沙箱前取回宿主机。`runPolicy` 的 enforce 项在 Daytona 上都算 unverified，enforce 下会在启动前拒绝；测试服务（`isolation.services`）不支持。回滚：删掉这一行，回到本地 Podman |
| `sandbox: await ecsSandbox(opts)` | 无 | ECS Fargate 沙箱（E1c/E1d，#497/#498，ADR 0015）：每个议题一个 Fargate 任务，议题结束即停止，`import { ecsSandbox } from "sandpipe"` 后配置里 `sandbox: await ecsSandbox(opts)`。`opts`：`stack`（CloudFormation 栈名，从它的 Outputs 拿集群、子网、任务安全组，部署见本文件「ECS 沙箱（部署）」一节）、`region?`（默认 AWS_REGION）、`image?` + `taskDefinition?`（已推好的镜像和跑它的任务定义，E1d #498：两者都给时镜像须和任务定义里某个容器的镜像一致，对不上就报错；只给 `image` 时用它自动注册任务定义；都不给时自动构建推送镜像再自动注册任务定义；只给 `taskDefinition` 报错；控制进程的策略只允许族名 `sandpipe` / `sandpipe-*`）、`containerfile?`（自动构建的基础 Containerfile，默认 `.sandcastle/Containerfile`）、`arch?`（默认 `arm64`，可给 `x86_64`；构建的 `--platform` 和任务定义的架构都跟它走）、`resources?`（配了 `runPolicy.resources` 就传它；`cpus` / `memoryMb` 向上取到 Fargate 合法组合，默认 2 vCPU / 4096 MB）、`assignPublicIp?`（默认 true；internal 模式下忽略、任务一律不配公网 IP）、`proxyHost?`（internal 模式下任务访问宿主机白名单代理用的控制进程地址，如 `10.0.0.9`；不填时经 EC2 实例元数据（IMDSv2）取 `local-ipv4`——控制进程自己跑在容器里时取不到（hop limit 为 1），要显式配。代理也只绑这个地址：须是本机绑得上的地址，控制进程在容器里跑时要用 host 网络，绑不上时报「宿主机白名单代理没起来」）、`readyTimeoutS?`（从 RunTask 到执行服务就绪的总超时秒数，默认 300；#1254 起就绪阶段的单个请求——`/health` 轮询与建工作目录的 mkdir——也各带「离截止剩余与 30 秒取小」的单请求超时，单请求超时按临时错误处理、整个步骤自动重跑）、`spot?`（默认 false；为真时 RunTask 改用 FARGATE_SPOT 容量提供者，任务被 Fargate Spot 回收时不算 agent 失败、单独最多整步重跑 5 次、记一条 transient 失败事件；回收前任务里的提交由 checkpoint 拉回，见 `checkpointS?`）、`checkpointS?`（默认 300 秒、0 关闭；会话中每隔这么久经执行通道把任务里的新提交打包拉回宿主机旁路 ref，只快进，不碰被 worktree 检出的议题分支；Spot 回收后的重跑在开工前把旁路 ref 快进进议题分支，不能快进（如第一个会话 syncOut 重放换过 SHA）就不覆盖、只记一次警告）。自动路径派生 Containerfile（项目的加一条执行服务脚本的 `COPY` 和 node 的 `ENTRYPOINT`——基础镜像里要有 node ≥ 22 和 bash），按内容哈希打标签（派生 Containerfile + 脚本 + 架构；内容没变就不重建——ECR 里已有这个标签时完全不碰引擎），用宿主机的 podman（没有再 docker）构建：**宿主机要有 podman 或 docker**。ECR 登录密码只走 `login --password-stdin` 的标准输入、绝不进命令行；构建和推送各打一行耗时日志。任务定义按族名 `sandpipe-<仓库哈希前 8 位>` 注册，镜像、cpu、内存、架构都对上就复用（旧版本不清理——控制进程策略没有 `ecs:DeregisterTaskDefinition`）。要把 `@aws-sdk/client-ecs`、`@aws-sdk/client-ecr`（只有自动构建才加载，给了 `image` 的配置不必装）和 `@aws-sdk/client-cloudformation` 和 sandpipe 装在一起（`pnpm dlx --package sandpipe --package @aws-sdk/client-ecs --package @aws-sdk/client-ecr --package @aws-sdk/client-cloudformation sandpipe run`，或在项目里 `pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-ecr @aws-sdk/client-cloudformation` 后 `pnpm exec sandpipe run`；已声明为可选 peer 依赖（`^3.0.0`），仍要按上面的命令自己装）。每个任务一个随机令牌，任务环境变量里只放它的 sha256，明文只在控制进程内存里；AWS 凭据走宿主机默认凭据链（EC2 实例角色），从不进任务。沙箱的环境变量不进 RunTask 请求（CloudTrail 会原样记录、`ecs:DescribeTasks` 也读得到），改随每次 `/exec` 请求走带令牌的通道发给任务里的执行服务。任务里的仓库 origin 是 syncIn 的 bundle、不是 GitHub 地址，sandpipe 把宿主机 gh 解析出的 `GH_REPO`（企业版主机再加 `GH_HOST`）注入会话 env，agent 的 `gh` 能定位到本仓库。任务带仓库、本次运行和议题号的标签（议题号是 `sandpipe.issue`，供按议题号反查任务），run 拿到运行锁后先停掉本仓库其他运行留下的任务（控制进程崩溃时不留旧会话并行）。控制进程收到 Ctrl-C / SIGTERM 退出时也停掉本次运行自己的任务（含还在创建中的），不留一直计费的孤儿任务；任务另带兜底寿命——执行服务没有进行中的请求、且连续 `runPolicy.timeouts.ticketS`（未配默认 60 分钟）没收到请求时自行退出、任务随之结束（进行中的 exec 请求含 agent 长会话不算空闲）；自带 `image` / `taskDefinition` 跑的是旧脚本，没有这层兜底。控制进程和任务须在同一 VPC，只按私有 IP 访问执行服务。`runPolicy.timeouts.commandS` 在这里自动生效（不用在 `opts` 里再配一遍）：单条命令超过时限时控制进程中断对执行服务 `/exec` 的请求，执行服务对整个进程组直接 SIGKILL（没有本地 Podman 的 TERM→宽限 10 秒→KILL，setsid 逃出进程组的进程收不到），返回退出码 124 和一行超时说明。回滚：删掉这一行，回到本地 Podman |
| `runPolicy` | `{ mode: "compat" }` | 沙箱运行策略：`{ mode: "compat" \| "enforce", resources: { cpus, memoryMb, pids }, timeouts: { commandS, stageS, ticketS }, mounts: { mode: "default" \| "minimal" }, network: { mode: "default" \| "internal" }, credentials: { allow: { <阶段>: [键名] }, deny: { <阶段>: [键名] } } }`，全部可选；`cpus` 允许正小数，其余数值要是正整数。不配时等于 `{ mode: "compat" }`，行为与现在完全一致：`compat` 从不拦截。形状先校验：`runPolicy` 及其子对象里的未知字段、枚举取了不认识的值、数值不是正整数、`credentials.allow` / `credentials.deny` 里的值不是字符串数组，都会在 `run` / `doctor` 启动前报配置错误并点出字段路径（如 `runPolicy.resources.memoryMb`、`runPolicy.credentials.allow.review`）。`credentials.allow` 是阶段凭据允许清单（阶段集合 prep / implement / verify / review / revise / fix / rebase / re-review / accept / gate，含门槛这类非 agent 阶段）：`allow` 里写了的阶段只拿列出的键（列了凭据全集之外的键忽略），没写的阶段拿凭据全集（verify 例外：没写自己的清单时继承 implement 的 allow / deny，ADR 0019），容器级 env 只能留所有阶段都允许的键；不配或留空时每个阶段都拿全集，与现在完全一致。accept 是例外（#706、ADR 0017）：验收会话永远拿不到平台 token——不论清单怎么写、配没配清单，所有已知平台 token 键（forge 的 token 键，以及 `GH_TOKEN`、`GITHUB_TOKEN`、`GH_ENTERPRISE_TOKEN`、`GITHUB_ENTERPRISE_TOKEN`、`GITLAB_TOKEN`、`GL_TOKEN`、`CI_JOB_TOKEN`）对 accept 总被去掉、agentApp 也不为它签安装 token。`credentials.deny`（#268 决定 3-a）反向收窄：`deny` 里写了的阶段从本该拿到的键（allow 算出的集合，没写 allow 就是全集）里再去掉列出的键，可与 allow 同时写、deny 优先，校验和 allow 一致（报 `runPolicy.credentials.deny.<阶段>`）。配了清单即生效：被任一阶段排除的键在容器级 env 里覆盖成空串，agent 会话和门槛命令（含 rebase 后的 typecheck、main 兜底检查）只拿本阶段允许的键、凭据值经 stdin 注入、不出现在任何命令行上，本阶段不允许的受管键 `env -u`；install（`onSandboxReady` 装依赖）只能拿容器级键（所有阶段都允许的键）。doctor 的运行策略一节也会逐阶段列出允许的键名，只列键名、不列值（列的是该阶段允许的键，不保证容器里有值）。配了的每一项再按沙箱 provider 分三态（`src/sandbox/capabilities.ts`）：已实施（`timeouts.idle`，值来自 `agentIdleTimeoutS`；默认 Podman 上的 `resources.cpus` / `memoryMb` / `pids` 、`timeouts.commandS` / `stageS` / `ticketS`、`mounts.mode`、`network.mode` 和 `credentials.allow` / `credentials.deny`）、不支持（默认 Podman 上其余任何一项）、未验证（自定义 `sandbox`，`credentials.allow` / `credentials.deny` 也是——注入靠 exec 的 stdin，自定义 provider 不保证支持；ECS 沙箱除外：`resources.cpus` / `memoryMb` 与任务定义的 CPU / 内存一致才算已实施、否则不支持，`resources.pids` 不支持，`timeouts.commandS` / `stageS` / `ticketS` 与 `network.mode` 已实施——internal 时任务走私有子网、出口经控制进程上的宿主机白名单代理（见「ECS 沙箱（部署）」一节；配置值同样由 `resolveProject` 自动注入，不用在 `opts` 里再配））。资源限额不分 compat / enforce，配了就施加：配了 `memoryMb` 或 `pids` 时默认沙箱换成仓库内的 Podman provider（`src/sandbox/podman.ts`），容器带 `--memory`（`--memory-swap` 同值，不能用 swap 绕过）、`--pids-limit` 和 `--init`（回收孤儿进程，免得僵尸占满 PID 额度）；只配 `cpus` 时照旧用上游 provider 的 `--cpus`。超限时命令被杀，stderr 末尾和宿主机日志各有一行「资源超限：内存 / 进程数」，同机并行的其他议题不受影响；门槛撞上资源超限不进 fix 会话，议题直接打 stuck（评论写明那一行），调大限额后去掉 stuck 再跑。磁盘没有硬配额：工作区是 bind mount，不受容器可写层限制，靠预检的 `minFreeGb` 监测剩余空间。时长限制按墙钟算，agent 一直有输出也会停（空闲超时 `agentIdleTimeoutS` 照旧保留）：`commandS` 管沙箱里的每条命令（门槛命令、git、每次 agent 调用），超时在容器里 TERM 这条命令的进程组和带标记的进程（setsid 逃出去的也算），10 秒后还在的 KILL，仍有残留就停掉容器，命令以退出码 124 返回、stderr 末尾写明原因；`stageS` 管每个阶段（一次 agent 会话，或一整次门槛、不算排队），`ticketS` 管一个议题的一次 build（从建沙箱到门槛跑完，落地不算），这两级超时取消正在跑的会话并停掉容器，议题打 stuck、评论写明哪一级、哪个阶段、限多少秒。配了任一项时长时默认沙箱同样换成仓库内的 Podman provider。`mounts.mode: "minimal"` 收窄挂载（同样换成仓库内 provider）：议题的各阶段（implement / review / revise / fix / re-review / 门槛 / rebase）和 main 兜底检查里宿主 `.git` 整体只读，只把提交要写的 `objects`、`logs`、本议题分支所在的 refs 目录和本 worktree 的 gitdir 叠成可写，agent 改不了 hooks、config 和 `origin/main`；编排器会在分支 ref 的前缀目录（`refs/heads/<前缀>`，分支名不带斜杠时不放）里放一个空的占位目录 `.keep`，git 删掉最后一个散 ref 或 pack-refs 时就删不掉这个目录——bind mount 绑的是目录的 inode，目录被删重建后挂载还悬在旧 inode 上，沙箱里 `git commit` 会报 Read-only file system（#697），放失败只打一行警告、照常起沙箱；本议题分支 ref 所在目录这一层不在挂载计划里（worktree 读不到分支）或宿主机上建不出来时，minimal 拒绝起沙箱并报错写明原因和处理办法（不会放宽成整个 `.git` 可写）；prep 挂从 origin/main 新建的专用 worktree，和议题阶段一样收窄 `.git`（worktree 只含已提交内容，没有 git 忽略的文件要盖）。`default` 挂载照旧；doctor 的「挂载」一节逐阶段列出实际挂载和残留风险（⚠ 是高风险）。`network.mode: "internal"`（同样走仓库内 provider）让每个阶段的容器都只接本项目的 Podman `--internal` 网络（没有出网路由），另起一个出口代理容器（`sandpipe-egress-<哈希>`，用项目沙箱镜像里的 node 跑，所以镜像里要有 node，onboard 的模板自带），只转发到白名单域名 443 端口的 HTTPS `CONNECT`：模型 API（`.anthropic.com`、`claude.ai`、`claude.com`）、forge（`.github.com`、`.githubusercontent.com`、`.gitlab.com`）、常见包仓库（npm、yarn、PyPI、Go proxy、crates.io、Maven Central、RubyGems），再加上 `models.json` 里每个 `ANTHROPIC_BASE_URL` 的主机和每个 git remote 的主机；白名单在 `src/sandbox/network.ts`。容器里设好 `HTTPS_PROXY` / `HTTP_PROXY`（大小写两套）和 `NO_PROXY=localhost,127.0.0.1,::1`；直接连 IP、IPv6、外部 DNS、宿主网关（`host.containers.internal`）都没有路由，所以这个模式下宿主机上的服务（如宿主机上的数据库）连不上。代理逐条记录放行 / 拒绝的 `CONNECT`（运行中用 `podman logs sandpipe-egress-<哈希>` 看），进程退出时删掉。`default` 保持现在的网络；doctor 的「网络（所有阶段）」一行列出网络范围（default 下带 ⚠）和白名单。`mode: "enforce"` 下出现不支持或未验证的项，`run` 在开任何会话之前拒绝启动，逐项列出和各自状态，并提示改成 compat 或删掉这些项；新 onboard 生成的配置默认 `runPolicy: { mode: "enforce", mounts: { mode: "minimal" }, network: { mode: "internal" }, credentials: { allow: { gate: [] }, deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } } }`（GitLab 上 `GH_TOKEN` 是 `GITLAB_TOKEN`；`mounts` 总是 minimal；`network` 默认 internal，但只给不从宿主机读服务地址的项目这样写——要从宿主机 `.env` 读服务地址的项目（isolation 里生成了 `toContainerHost`）在 internal 下连不上宿主机上的服务、第一个议题会跑不通，这类项目写 `network: { mode: "default" }` 并配中英注释，说明改用 `isolation.services` 声明测试服务后再改成 internal；`credentials.allow.gate: []`：gate 拿不到 forge token 和 `.sandcastle/.env` 里的其他键，install 也拿不到 `.env` 的键，测试要用的键得自己加进清单；`deny` 让 review / re-review 也拿不到 forge token——议题、评论和 PR 意见由编排器读好注入、代拍板评论由编排器代发，这两个会话不再需要它，删掉 deny 即回滚）、不预填限额；doctor 会列出模式和每项的生效值与状态，compat 下 warn、enforce 下 fail。边界：`runPolicy` 降低的是单机上 agent 误操作和凭据泄露的风险，不是强多租户隔离——所有议题共用同一个 Podman 宿主（虚拟机）内核和运行用户，容器逃逸、内核漏洞和侧信道都不在防护范围内，不要用它同时跑互不信任的租户；doctor 里带 ⚠ 的挂载 / 网络项和标成不支持 / 未验证的项就是还没落实的部分 |
| `redactOutput` | `true` | 输出前脱敏已知敏感值：`.sandcastle/.env` 里有值的各项、agent 现签的 token、通知 webhook URL，在文字离开流水线的所有出口——issue / PR 的标题和正文、评论（含关父议题的评论）、通知消息（含 CLI 崩溃通知）、写进评论和终端的一行报错、本地错误日志、agent 会话日志（run 返回后读回改写）、门槛日志与 PR 里 Gate 一节的文字、`usage.jsonl` 的记录——里替换成 `***`。长的值先替换；不到 8 个字符的值不动，也不识别编码后的泄露；按已知值字面匹配，跨行的值、JSON 转义后的 `"` 和 `\` 匹配不上。配 `false` 时全部原样输出（回滚开关） |
| `scope` | `{ required: false }` | 多人分议题的团队规则（#370、ADR 0014）：`required: true` 时没设范围就拒绝启动，防止有人漏配后把全仓库的议题都扫走。范围本身每人本地设、不写进这份提交的配置，两种方法（命令行优先）：`.sandcastle/.env` 里写 `SANDCASTLE_SCOPE=label:<标签名>`（不提交、每人一份），或运行时 `sandpipe run --scope label:<标签名>`。设了范围就只处理范围内的议题（范围条件之外还要带 `Sandcastle` 标签），其余议题不 prep、不评论、不加减标签；`main-broken`、`flaky` 议题是仓库级的，不受范围限制。两种写法，逗号分隔多项表示「且」：`label:<标签名>`，和 `assignee:<登录名>`——`assignee:@me`（本机 `gh` / `glab` 登录的账号，推荐写法）处理指派给该登录名或没指派人的议题（已指派给别人的不碰，没指派人的议题靠认领防重）；`assignee:` 最多写一个。启动日志第一行写出当前范围 |
| `prAcceptance` | `{ enabled: false, autoMerge: false, audit: 不配 }` | PR 验收（ADR 0017，见 `docs/adr/0017-pr-acceptance.md`）：`enabled` 打开后每轮调度顺带验收本仓库分支上可信作者开的 PR——只读：先对 PR 合进最新 base 的本地临时合并结果跑完整门槛（不带平台 token，输出约定同上一节：失败用例重跑后仍失败判打回、带 `GATE_FLAKY` 重跑才过的文件记进验收报告且 PR 照常通过），再起只读会话出报告（落在 `.sandcastle/logs/pr-accept/`、结论记进 `pr-accept.json`）；会话结束后由控制进程把结论发到 PR 上：打回以 agent 身份发 Request changes review（没配 `agentApp` 或发不了时退宿主机普通评论）并打 `sandcastle:accept-failed` 标签，同一 PR 的新 SHA 重验通过后去掉，留给人时评论写明原因。草稿和带 `sandcastle:no-accept` 的 PR 跳过。`autoMerge` 进一步允许依据齐全、全部检查通过的 PR 自动合并；已有的合并闸门（受保护路径、`humanMerge`、`main-broken`、平台检查）照常生效。`audit` 是漏洞审计命令（如 `"pnpm audit --audit-level=high"`，高危及以上门槛写在命令里），配了时在验收沙箱里、会话前跑一次：退出码非 0 或执行出错只在报告末尾追加 `audit` 一节（输出末尾约 3000 字，遮盖后进围栏块）并在 `humanMerge` 里标 `"audit"`、不改结论——base 上已有的漏洞也会被算进去，打回不公平，但不能自动合并；不配时这一节写「未配置」。audit 需要沙箱能访问包管理器的 registry，网络不放行时结果会一直是需人合并；audit 有时长上限（`runPolicy.timeouts.stageS`，没配时 600 秒），超时也算未通过。PR 的改动命中 `browser.pagePaths`（`pageFiles`）且 PROJECT.md 有「浏览器验收」节时，验收会话先建独立测试租户、装依赖再跑浏览器验收，每张截图由 `screenshot-checker` 子代理核对；步骤 ❌、截图过期或核对不通过时打回，截图由宿主机身份另发评论（#754）；没配「浏览器验收」、环境起不来或会话没交浏览器验收产物时留给人。各项默认如前列，不写时功能关闭、行为不变。`enabled` 打开后验收会话优先占一个并行空位（空位占满的那轮不起会话），验收门槛排在议题的门槛前、main 兜底最后；关掉时空位与门槛顺序都和原来一样（#664）。冲突时（临时合并合不进最新 base）再接一次冲突补救：交付流水线在 PR 分支上解冲突、复审，过了由宿主机普通 push（不 force），每个 head 只补一次，失败在 PR 上发脱敏后的补救评论请作者自己解决；只在没配自定义 `sandbox`（自定义沙箱的挂载由它自己决定，按会话强制 minimal 对它不生效）、非 isolated provider 且分支空闲时才补救，否则只记日志跳过（#746）；补救会话无论 `runPolicy.mounts` 怎么配都按会话强制 minimal 挂载，没配 minimal 的项目也能补救（#761） |
| `notify.env` | `SANDPIPE_NOTIFY_WEBHOOK` | 主动通知：存 webhook URL 的 `.sandcastle/.env` 变量名（文件里为空时取宿主机同名环境变量；没配 URL 时什么都不发——URL 不进配置文件、日志和评论，沙箱 env 里清空，agent 拿不到）。议题被打 stuck（宿主机打的，或 prep 会话打的——会话结束后查一次标签才知道）、autoMerge 关着留 PR 等人合并（`prAwaitingMerge`：通知带 PR 链接、不是议题链接；其他留给人的出口照旧发 `leftForHuman`）、main 兜底完整测试失败（main-broken）、一个阶段的全部档案撞上限额进入等待（和限额评论一起去重：同一次等待只发一条，重启后不重复）、prep 撞限额（每个进程一条）、当天 token 合计到上限（budget：从没到变成到的那一轮发一条，回到上限以下后再到会再发；单个议题上限照旧走 stuck 通知）、调度轮连续 2 轮撞临时错误（scheduleFailing：结束运行的前一轮叫人来看——第 3 轮照旧结束运行、发 crashed）、同一类临时错误在调度重试里连续 3 次（transientRepeated：按 `classifyFailure` 的错误类别计数、不按错误原文——类别换了从 1 重数，调度轮成功一次清零；只统计主循环的调度重试）、范围内有可开工议题却连续 3 轮没开工（controllerIdle：开工、没活可做或空位全满都清零——认领失败算空转）、作者不可信的议题打上 needs-triage（needsTriage：标签打上才发）、磁盘预检的问题文本变了（diskLow：从没问题变成有问题、或问题文本变化才发——剩余字节数每轮都变、不进文本没法去重；磁盘预检只在有空位的轮跑，空位全满的那几轮不检查）、每天到点的待办清单（digest：发送时间见 `notify.digestAt`；「今天已发」记在 `.sandcastle/logs/digest.json`，读不回当没发过，最坏多发一次）、`run` 异常退出时 POST 一条 JSON（generic 格式：`{ text, event, issue, url, reason, action }`；`text` 固定四行——发生了什么 / 为什么（已脱敏）/ 下一步 / 链接，给人看，Slack incoming webhook 直接认 generic 或 slack 格式；飞书的群机器人走 `notify.targets` 的 `feishu` 格式（text 消息、可配签名），企业微信、钉钉的群机器人仍要各自的格式、不支持；下一步这行优先放调用方算好的 action——该段转义 mrkdwn 的 `<` `>` `&`、按码点超过 1500 字截断并注明——没传时放按事件写好的固定建议（带具体命令）；链接这行只放议题 / PR 链接和「在本机运行 `sandpipe ui` 查看」，不放控制台链接（控制台链接带 token、端口随机），`action` 字段是同一段脱敏后的原文、不转义不截断，给自建接收端用）；budget、scheduleFailing、diskLow、digest 这几类运行级事件不属于某个议题，不带 issue 字段；发送失败（抛错、5xx、429）等 5 秒重试一次，仍失败才打一行警告，不阻塞运行（4xx 不重试；异常退出那条和 `doctor --notify-test` 也不重试）。每条通知先分级（#1011，`src/notify-policy.ts`；ADR 0020）：需要动作 / 提醒 / 信息三级，控制进程的正常退出（exited）定为信息级、不再推送（异常退出照旧发 crashed）。发送前过一层策略包装器做去重和催办：同一议题同一类事件每 `notify.dedupeMinutes` 最多推一次（运行级事件按事件去重）；limited 通知按模型档案去重——每个档案只推一次，档案不在限额表里（被 `sandpipe limits clear` 清掉或记录过期）后才再推；stuck 超 `notify.remindStuckHours` 无人处理、PR 等合并超 `notify.remindPrHours` 各再催一次，之后每 `notify.remindEveryHours` 催一次、处理完为止。这些状态存 `.sandcastle/logs/notify-state.json`，重启不丢；文件缺失或坏 JSON 按空状态处理（不会因此吞掉需要动作级的通知），文件里还留最近 50 条已发的已脱敏通知给控制台读。异常退出那条在进程退出前发（最多等 10 秒）、不重试；目标认 `notify.targets` 的全部推送目标（#1043：cli 平时不加载项目配置，异常出口尽力读一次，读得到就逐目标发、各用目标自己的变量名，读不到退回默认变量名 `SANDPIPE_NOTIFY_WEBHOOK`）。`sandpipe doctor` 逐个目标检查，只报每个目标的 URL（和飞书密钥）变量有没有值、不回显值，配了 URL 的各发一次请求试连（连不上只警告）；`sandpipe doctor --notify-test` / `sandpipe notify --test` 改为逐个目标各发一条 `test` 事件的测试消息、逐目标报结果（`--fix` 时不发；变量取值与正式发送一致：`.sandcastle/.env` 里该键的非空值优先、为空取宿主机同名变量，没有 `.sandcastle/.env` 文件视为未配置、不发，`.env` 里的空串不盖宿主机变量） |
| `notify.targets` | — | 多目标推送（#1013，ADR 0020）：一组推送目标，各向自己的 webhook 发自己的消息体。每项是 `{ format, env, secretEnv?, minLevel? }`，`format` 取 `generic` / `slack` / `feishu` 之一：`generic` 发 `notify.env` 那行描述的原样 JSON（Slack incoming webhook 也直接认），`slack` 只发 `{ text }`（Slack incoming webhook），`feishu` 发飞书群机器人的 text 消息（`{ timestamp, sign, msg_type: "text", content: { text } }`）。`env` 是存该目标 URL 的 `.sandcastle/.env` 变量名；可选 `secretEnv` 是存飞书签名密钥的变量名（HMAC-SHA256，key 为 `<unix 秒>\n<密钥>`、消息为空串、结果 base64——时间戳是秒，飞书允许正负 1 小时，重试带着同一个签名仍在窗口内）。URL 和密钥都只从 `.sandcastle/.env`（文件里为空时取宿主机同名变量）读、逐个登记成脱敏的敏感值，并和 `notify.env` 一起在沙箱 env 里清空，agent 一个都拿不到。可选 `minLevel`（`action` / `remind` / `info`，缺省 `remind`）按事件的级别过滤（#1011 的三级）：`action` 目标只收需要动作级，`remind` 目标收需要动作和提醒两级，`info` 目标全收——`test` 事件不受 `minLevel` 限制，`doctor --notify-test` / `sandpipe notify --test`（#1014）能发到每个目标。单个目标发送失败只警告：不影响其他目标、也不挡运行。写了 `targets` 时 `notify.env` 不再额外合成目标，但它的变量名照样进沙箱清空列表；不写 `targets` 时旧的单 webhook 配置照旧等于一个 `minLevel: "info"` 的 `generic` 目标（payload 与之前逐字一致，每日摘要照发）。不是数组、空数组、`format` / `minLevel` 不认识、或变量名不是「大写字母或下划线开头、只含大写字母数字下划线」都启动报错；控制台设置页只读列出这些目标——format、变量名、最低级别和「是否已设置」（只写变量名与「已设置 / 未设置」，不出原值，#1060） |
| `notify.digestAt` | `"09:00"` | 每日待办汇总的发送时间（#699）：本地时间 `HH:MM`（控制进程所在主机的时区，不另设时区配置）、`false` 关闭，格式不对启动报错。控制进程每天到点后经 webhook 发一条待办清单（内容同 `sandpipe todo`）——清单空就不发，进程没在跑的那天也不发 |
| `notify.dedupeMinutes` | `60` | 同一议题同一类事件的静默时长（#1011）：通知策略（见 `notify.env`）在这个分钟数内最多推一次（运行级事件按事件去重）；要正数，非正数或非数字启动报错。带档案名的 limited 通知不走这个窗口——按档案去重，档案不在限额表里后才再推 |
| `notify.remindStuckHours` | `4` | 议题 stuck 超过这么多小时就再催一次（#1011），仍未处理时每 `notify.remindEveryHours` 催一次；人处理过（stuck 标签摘掉）的议题再次 stuck 重新计时。要正数，非法值启动报错 |
| `notify.remindPrHours` | `2` | PR 等合并超过这么多小时开始催（#1011）——`prAwaitingMerge` 事件接上线（控制台二期）后生效。要正数，非法值启动报错 |
| `notify.remindEveryHours` | `24` | 催办的重复间隔（#1011）：stuck 议题或等合并的 PR 一直没人处理时，第一次催办之后按这个间隔重复。要正数，非法值启动报错 |
| `console.dispatchOnRemote` | `false` | 控制台页面上的一句话派活（#1325，由 #1326 接线）：控制台绑在本机地址（`127.0.0.1`、`::1`、`localhost`）时才允许派活；绑到非本机地址时要显式设 `true`——控制台现在仍只绑 `127.0.0.1`（ADR 0018），这是给非本机监听留的防御性开关；写了非布尔值启动报错 |
| `integrity` | 无 | 合并前的一致性检查：`{ name, command(head, baseRef), broken(baseRef) }`。比如检查数据库迁移链有没有分叉：rebase 没有文本冲突，迁移链也可能断 |
| `appendOnlyFiles` | `[]` | 只追加的索引文件。几个议题同时追加不算改同一个文件，可以并行 |
| `acceptancePrep(branch)` | 无 | 改了页面的议题，PR「验收说明」最前面固定的准备步骤 |
| `browser.pagePaths` | `[]` | 页面文件路径（相对仓库根）的正则数组，如 `[/^app\/routes\//]`；议题改到匹配的文件算「改了页面」。onboard 按探测到的前端框架（next、remix / react-router、nuxt / vue、svelte、astro，其它有网页界面的项目按 `src/` 下的 tsx / jsx / vue / svelte / css）写默认值，没有网页界面不写 |
| `protectedPaths` | `[]` | 受保护路径（相对仓库根、不带前导 `/`，和 `git diff --name-only` 的输出一致）的正则数组，如 `[/^\.github\//, /^migrations\//]`。议题的最终 diff（review / 打回 / fix 之后）改到命中的文件就不自动合并，留 PR，评论逐条列出「文件 — 命中的规则」；rebase 时 agent 解过冲突的，push 前重取 diff 再查一次。配了规则但取不到 diff 时也留 PR。议题的实现指引里写一项 `- **Protected**: \`path\`, \`dir/\``（相对仓库根，`/` 结尾表示目录下所有文件，否则与 diff 里的文件全等）声明要改这些文件，再由有写权限的人（不是 agent 身份）给议题打 `sandcastle:allow-protected`（`labels.allowProtected`）才放行：被允许的命中不挡合并，PR 正文多一节 `## Protected paths` 标出来（已有 PR 时出现在更新评论里；rebase 解冲突后新改到的放行文件另发一条评论）。开头的 `./`、`/` 会去掉；因受保护路径留 PR 时，评论会列出一个文件都没匹配上的放行项；指引列了放行项但议题没有有效的标签时，评论说明怎么确认。`onboard` 按探测结果写默认值：有快照（`__snapshots__/` 或 `.snap`）写 `/(^\|\/)__snapshots__\//`、`/\.snap$/`，有 Playwright 快照目录写 `/-snapshots\//`（有网页界面或探测到 Playwright e2e 的项目即使还没有快照文件也默认写它，见「浏览器验收」一节），有 `.github/workflows/` 写 `/^\.github\/workflows\//`，探测到迁移目录写 `/^<目录>\//`，都没有就不写；`sandpipe doctor` 列出当前的规则。lockfile 不进默认值（加依赖的议题都会改它），需要的项目自己加（见 `docs/adr/0003-protected-paths.md`） |
| `trustedAuthors` | `[]` | 额外视为可信的议题作者登录名，例如没装成 GitHub App 的机器人账号。议题作者是机器人、在这个名单里、或在仓库有 admin / write 权限（maintain 算 write）才算可信——agent 身份（`agentLogin`）例外，即使是机器人也不算。工作流 bot `github-actions` 也默认不可信——仓库里任何工作流都能借它的身份转发外部内容（测试报告、表单或崩溃上报转成的议题、命令回帖、`pull_request_target`）；要信任就把它加进本名单。比较不分大小写、认 `app/` 和 `[bot]` 写法。不可信、又没有 `sandcastle:trusted` 的议题不 prep、不开工，打 `needs-triage` 并评论一次。评论里的标记（评审已过、reprep、限额等待）只认宿主机身份（运行流水线的登录名）写的，代拍板另认 `agentLogin`；PR 上的 `/sandcastle`、Request changes 只认可信作者（agent 身份不算），等 CI 期间发的打回也会挡住自动合并（#913）。agent 在沙箱里读评论只看 `author_association` 是 OWNER / MEMBER / COLLABORATOR 或机器人（github-actions 除外）的，不看这个名单 |
| `beforeSchedule()` | 无 | 每次调度开头在宿主机上跑的维护 |
| `texts` | 通用版 | 自动开的议题和内联提示词的正文 |

## 通知

配了 `notify.env` 或 `notify.targets`（见上面可选表的两行）时，流水线需要人注意的事件会向每个目标推送一条四行消息（ADR 0020）。每个事件有级别，级别决定哪些目标收得到：

| 事件 | 级别 |
|---|---|
| `stuck` | 需要动作 |
| `mainBroken` | 需要动作 |
| `prAwaitingMerge` | 需要动作 |
| `crashed` | 需要动作 |
| `leftForHuman` | 需要动作 |
| `limited` | 提醒 |
| `budget` | 提醒 |
| `scheduleFailing` | 提醒 |
| `diskLow` | 提醒 |
| `transientRepeated` | 提醒 |
| `controllerIdle` | 提醒 |
| `needsTriage` | 提醒 |
| `exited` | 信息 |
| `digest` | 信息 |
| `test` | 信息 |

需要动作指不处理流水线就停在那里；提醒指流水线在降速或空转；信息级仅供参考。默认只推前两级：`exited` 被通知策略挡下不推，`digest` 只送到 `minLevel` 设为 `info` 的目标，`test` 不受 `minLevel` 限制、发给每个配了 URL 的目标（`sandpipe notify --test`）。

| 阈值 | 默认值 |
|---|---|
| `notify.dedupeMinutes` | 60 分钟 |
| `notify.remindStuckHours` | 4 小时 |
| `notify.remindPrHours` | 2 小时 |
| `notify.remindEveryHours` | 24 小时 |

同一议题同一类事件在 `notify.dedupeMinutes` 内只推一次（运行级事件按事件去重，`limited` 按模型档案去重）。stuck 议题和等合并的 PR 在 `notify.remindStuckHours` / `notify.remindPrHours` 之后仍没处理就各催一次，之后每 `notify.remindEveryHours` 一次，直到人处理；人处理过的（比如摘掉了 stuck 标签）不再催，再发生时重新计时。状态落在 `.sandcastle/logs/notify-state.json`，控制进程重启不丢。四个阈值都可在上面的可选表里配置（正数）。

一个配了 Slack 目标和一个开了签名的飞书目标的示例：

```ts
notify: {
  targets: [
    { format: "slack", env: "SLACK_WEBHOOK_URL" },
    { format: "feishu", env: "FEISHU_WEBHOOK_URL", secretEnv: "FEISHU_SIGN_SECRET" },
  ],
},
```

值写在 `.sandcastle/.env` 里 `env` / `secretEnv` 给出的变量名下，永不提交；`minLevel` 不写默认 `remind`（该目标只收需要动作和提醒两级，设为 `info` 全收）。`sandpipe doctor` 逐目标检查连通性，`sandpipe notify --test` 给每个目标各发一条测试消息。

一条 stuck 议题的示例消息（固定四行）：

```text
Sandcastle：#7 https://github.com/acme/app/issues/7 — 议题卡住了
为什么：连续 3 次没过测试门槛
下一步：去掉 `sandcastle:stuck`，下一轮会重新调度。
链接：https://github.com/acme/app/issues/7 — 在本机运行 `sandpipe ui` 查看
```

最后一行带议题或 PR 链接和在本机运行 `sandpipe ui` 的提示；控制台地址本身（带 token、端口随机）不进推送。

## 目标分支

不是每个议题都该直接合进 `baseBranch`：一批改动可以先聚在一个集成分支上，要上线时再由人对 `baseBranch` 开 PR、审核后合并。一个议题的目标分支按下面的顺序解析（ADR 0016）：

1. 议题上的 `branch:<分支名>` 标签——只按第一个冒号切、后面的整个都是值；值要是合法的分支名（#1235：只允许 `A-Z a-z 0-9 . _ / -` 再套 `git check-ref-format --branch` 的规则——分支名会被放进 shell 命令行，shell 元字符与非 ASCII 一律拒绝），议题上有多个 `branch:` 标签是硬错误（不猜；值等于 `baseBranch` 不算错误，照用）；
2. 这里的 `branches` 规则，按数组顺序，第一条命中的生效：

```ts
branches: [
  { assignee: "alice", branch: "feat/alice" },              // 按处理人，比对不分大小写
  { label: "ui", branch: "feat/ui" },                       // 按标签
  { assignee: "bob", label: "api", branch: "feat/bob-api" }, // 两个都写：都要满足（且）
],
```

3. 都没有就用 `baseBranch`——和不配时完全一样。

既没写 `assignee` 又没写 `label` 的规则匹配不了任何议题，配置校验会拦下它，同样被拦下的还有 `branch` 不是合法分支名的规则（同一套白名单 + `check-ref-format` 校验，#1235）、`branch` 等于 `baseBranch` 的规则（要合回 `baseBranch` 的议题不用写规则）。想要「满足其一」就拆成两条规则。

解析结果已经接线生效（#592）：工作分支从 `<remote>/<目标分支>` 切出，PR 的 base、门槛前 rebase、冲突处理和「相对 base 没有改动」的判断都用目标分支；目标分支在远端不存在时先从 `baseBranch` 建出来推上去（日志写明），目标分支等于 `baseBranch` 时行为一字不差。合并前守卫核对 PR 的 base 与目标分支一致（#594）：不一致或读不到都拒绝自动合并、留 PR 给人；合到非 `baseBranch` 的集成分支时由 Sandcastle 关议题并留言「已合并到 `<分支>`（PR #n），上线需 `sandpipe promote <分支>`」。从集成分支对人开的 PR 已提供（#586）：`sandpipe promote <分支>` 对 `baseBranch` 开 PR——正文列出分支上合入的议题与相对 `baseBranch` 的提交数，只开不合并、不打任何放行标签，审核与合并都由人决定。

集成分支还会自动跟上 `baseBranch`（#604）：每轮调度对「有在做议题」的集成分支各查一次，落后于 `baseBranch` 就合进一个以集成分支为第一父、`baseBranch` 为第二父的合并提交（用合并、不用 rebase——集成分支上已合入的议题不能被改写），无冲突就普通推送（不 force），有冲突只打警告列出冲突文件、不推送，并自动开一个带 `ready-for-human` 的 `sandcastle:sync-conflict` 议题（同一分支已有开着的就不重复开，正文写明分支和冲突文件，见标签表），由人合并解决后关议题。`baseBranch` 上有开着的 `sandcastle:main-broken` 议题时这一轮跳过同步——不把已知坏掉的 base 合并进集成分支。`syncBranches: false`（默认 `true`）关掉自动同步，集成分支与 `baseBranch` 的合并由人自己维护。

依赖只认合在同一目标分支或 `baseBranch` 上（#601）：目标分支是集成分支的议题，`## Blocked by` 里的议题已关闭但合在另一条分支上时不开工——它的改动在本议题的分支上看不到。判断用 git、不靠标签：被依赖议题的合并提交要是 `<remote>/<目标分支>` 或 `<remote>/<baseBranch>` 的祖先（合并提交从平台拿，#600；查不到已合并 PR 的依赖按落地算，与老行为一致）。这样的议题会打上 `sandcastle:stuck` 并留言「依赖 #n 合在 `X`，本议题目标是 `Y`」；等依赖进了目标分支或 `baseBranch`（比如用 `sandpipe promote X` 合进 main）后，去掉 stuck 标签就恢复调度。目标分支都是 `baseBranch` 的老场景，关闭的 blocker 仍算落地——行为一字不变，也不多调 forge、不多跑 git。

## 进程守护

无人值守长跑（过夜、周末）时，把 `sandpipe run` 交给进程守护，在跑 worktree 的那台机器上：Linux 用 systemd，macOS 用 launchd。一个项目一个实例——运行锁会让同一项目的第二个实例马上报错退出。配 `maxIdlePolls: Infinity`（见「可选」表）让它不自己退出：默认下连续空转到数就以退出码 0 退出，`Restart=on-failure` 不会拉起，launchd 的 `KeepAlive` 则每次空闲退出都重启一轮。

- **路径与环境**：`WorkingDirectory` 设为项目根。用户 unit / launchd 代理不继承 shell 的环境：`HOME` 要设（gh 和 Claude 的配置在里面），`PATH` 要能找到 `node`、`git`、`gh`、`podman`。跑发版的包——全局安装（`sandpipe run`），或固定版本的 `npx sandpipe@<version> run` / `pnpm dlx sandpipe@<version> run`。
- **重启策略**：systemd 用 `Restart=on-failure` 加 `RestartSec`（重启间隔拉开，环境坏掉时不会疯狂打转）；`KillMode=mixed` 让停服务的 SIGTERM 到主进程，剩下的子进程清掉。失败的重启计入 systemd 的启动限制——长跑的服务把 `StartLimitBurst` 调大。launchd 用 `KeepAlive`。
- **停服务**：只有 SIGTERM——`systemctl stop`（或 `launchctl unload`）——能可靠优雅退出：第一个信号后不再领新活（不开新议题、不恢复 merging、不 prep、不挑新的 PR 验收候选），在跑的会话自己跑完；等不是在等 forge 检查的议题都清空后退出码 143（第二次信号不再等、立即退出）。超过 `SANDPIPE_STOP_TIMEOUT` 秒（默认 600）还没等空就放弃等待，走同一条退出路径强杀，还在进行中的议题照今天 Ctrl-C 一样记 `cancelled / interrupt`。终端里的 Ctrl-C 不是可靠的停法：信号发给整个前台进程组，`podman exec` 的子进程直接被切断而不是收尾——停服务用 `kill <pid>`（SIGTERM）或交给守护。守护自己发起的停止不会再拉起；systemd 默认把退出码 143 当失败（停服务后 unit 显示 `failed`），所以示例里配了 `SuccessExitStatus=143`，`TimeoutStopSec`（示例 15 分钟）要在默认 600 秒的 drain 上限之上，systemd 自己的强杀不跟 drain 抢跑。`kill -9` 后残留的 `run.lock` 由下次启动接管：锁里是一份租约（pid、host、本机标识、进程启动时间），记下的 pid 已死、或活着但已被别的进程复用才接管；是不是同一台机器先比稳定的本机标识（machine-id / IOPlatformUUID），取不到才比 hostname——macOS 的 hostname 会随网络变，改了名不再挡本机死锁的接管（#483）；另一台机器上的活租约一律不接管，启动报错里带持有者的 pid 和 host。
- **日志**：终端输出进 journald（`journalctl --user -u sandpipe.service`）或 launchd 的 `StandardOutPath` / `StandardErrorPath` 文件，后者不会自动轮转——长跑自己配 newsyslog。`.sandcastle/logs/` 下的文件由流水线自己清：`.log` 最后修改超过 14 天就删，`errors.log` 到 10 MB 轮转为 `errors.log.1`；`usage.jsonl` 等数据文件不删。失败还会往 `events.jsonl` 各追加一条 JSON 行——每个失败出口都记一条（门槛、build、落地失败，prep 会话失败，rebase / merge 失败，认证失效，受保护路径和浏览器验收挡合并，撞用量限额，资源超限，临时错误的每次重试带序号（含调度轮撞上 forge 临时错误时的整轮重跑，重试用完再记一条；记完后本轮跳过，连续 3 轮才结束运行），以及 Ctrl-C / SIGTERM 和 `sandpipe cancel` 的取消），每条带类别、原因、脱敏后的证据和对应的通知——和其他数据文件一样不删。控制进程每轮调度后（空位全满、不调度的一轮也写）还写一份指标快照：`.sandcastle/logs/metrics.json`，加一份内容相同的 Prometheus 文本格式 `metrics.prom`（`sandpipe_` 前缀、计数 gauge，按类别的失败带 `class` 标签；给 node_exporter 的 textfile collector 读，不开 HTTP 端点、也不加配置项）——在跑的议题（议题号、阶段）、队列、最近 24 小时合并数 / stuck 条数 / 按类别失败数 / 平均交付耗时、当天 token，全部从上面这些本地文件算出（派生视图，缺文件坏行按「没有」）；本地原本没有「合并了」的记录，所以合并成功时往 `merges.jsonl` 追加一行（议题号、PR、时间），同样不删。同一轮还会原子写一份队列快照 `.sandcastle/logs/queue.json`（写失败只警告、不挡调度），记每个候选议题的状态——`scheduled` / `skipped` / `running`——和控制器手里已有的议题标题（可选字段 `title`，拿不到或空串就不写），skipped 的带没开工的原因：blocker 还没关、`Blocked by` 里的议题号平台查不到、和别的议题或 PR 改同一文件、议题其实已关闭、目标分支解析失败、依赖合在别的分支、本地已取消、本轮空位占满，或当天 token 合计到了上限（spendLimit.dayTokens）——那一轮预检不过，在跑的议题保持 running，其余候选都以当天上限为没开工的原因。`sandpipe cancel <交付 ID>` 要停一个在跑交付时往 `.sandcastle/logs/requests/` 写一个取消请求文件，控制进程几秒内消费掉（消费完就删）：中止那次尝试、本地交付状态记为已取消、证据全保留，之后的调度不再自动重跑这个议题。要把取消（或崩溃留下）的交付拉回来，`sandpipe retry <交付 ID>` / `sandpipe resume <交付 ID>` 往同一目录写 `retry-` / `resume-<交付 ID>` 请求文件，由控制进程（正在跑的，或下一次 run）在调度之前消费：retry 为同一交付开一次新尝试——旧尝试的历史文件不覆盖，`runs` 两次都能看到；resume 按现有恢复路径继续、尝试号不变；两者都不写平台、不改标签，带 `sandcastle:stuck` 的议题不会被调度，请求要等人手动去掉标签后才被消费。`sandpipe report [<议题号>]` 把这些本地文件渲染成 `.sandcastle/logs/reports/` 下的一份静态 HTML 报告（`<议题号>.html`，不传议题号写 `all.html`）——交付与尝试的阶段和结果、失败事件、截图和日志链接——除这一份文件和配了 `artifacts.s3` 时补下载回来的产物目录外不写任何东西（尽力读项目配置，读不到就跳过）。写出前报告还做一遍凭据扫描：内嵌文本先按已知原值（`.sandcastle/.env`、Claude 凭据键、全部通知目标的键）脱敏，再用原值扫 HTML（原值与转义后的值各一遍）和报告链接到的文本文件（`.log`、`.md`、`.json`、`.jsonl`、`.txt`）——扫到就拒绝写出报告，逐处报「文件:行:列」和键名（不回显值）、退出码 1；没扫到才写出文件并在报告末尾附「凭据扫描结果」一节（键名清单、扫描的文件数、结论，以及截图不做 OCR、agentApp 现签的临时 token 离线拿不到两条说明）。少于 8 个字符的值跳过；凭据扫描认全部通知目标的键（#1043：`notify.targets` 各目标的 env / secretEnv 变量，从 `.sandcastle/.env` 或宿主机同名变量读值）。
- **凭据与环境变量**：Claude 凭据照旧放配置目录的 `.env`（默认 `.sandcastle/.env`，设了 `SANDCASTLE_PROJECT_DIR` 时跟它走）——unit / plist 里不写任何密钥。可选环境变量：`SANDPIPE_LANG`（zh / en，只管终端）、`SANDPIPE_NOTIFY_WEBHOOK`（异常退出那条在 `.sandcastle/.env` 里为空时从宿主机环境变量取）、`SANDPIPE_STOP_TIMEOUT`（优雅退出收到第一个 SIGTERM 后等在跑会话的秒数，超时强杀；非负整数，默认 600——别的值警告后用默认；超过 2147483（约 24.8 天，Node 定时器能等的上限）警告后按上限算）、`SANDCASTLE_ONLY`（逗号分隔议题号；被选议题拆出的子议题自动算进指定范围；守护进程下一般不设；只是初始值——配置目录下的 `.sandcastle/only.txt` 每轮重读、存在时优先，改范围不用重启，文件不提交；控制台设置页可直接编辑，#1058）。

示例（systemd 用户 unit，`~/.config/systemd/user/sandpipe.service`；`systemctl --user enable --now sandpipe` 启用——不开 `loginctl enable-linger` 时用户单元登出后跟着停）：

```ini
[Unit]
Description=sandpipe run（我的项目）
# 失败的重启计入 systemd 的启动限制，长跑的服务留出余量
StartLimitBurst=10

[Service]
WorkingDirectory=/path/to/project
# 用户 unit 不继承 shell 的 PATH——node、git、gh、podman 在哪要写全
Environment=PATH=/home/you/.local/share/pnpm:/usr/local/bin:/usr/bin:/bin
Environment=HOME=/home/you
ExecStart=/home/you/.local/share/pnpm/sandpipe run
Restart=on-failure
RestartSec=30
# 停服务的 SIGTERM 到主进程，停领新议题、等在跑会话结束（退出码 143），剩下的子进程清掉
KillMode=mixed
# SIGTERM 后的退出码 143 是正常停止，不算失败
SuccessExitStatus=143
# 比默认 600 秒的 drain 上限（SANDPIPE_STOP_TIMEOUT）长，systemd 自己的强杀不跟 drain 抢跑
TimeoutStopSec=15min

[Install]
WantedBy=default.target
```

示例（launchd 代理，`~/Library/LaunchAgents/com.example.sandpipe.plist`；macOS 上 podman 跑在虚拟机里、开机不会自己起——先 `podman machine start`，或给虚拟机也配一个代理）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.sandpipe</string>
  <key>WorkingDirectory</key>
  <string>/path/to/project</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/sandpipe</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/Users/you</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/you/Library/Logs/sandpipe.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/Library/Logs/sandpipe.log</string>
</dict>
</plist>
```

## ECS 沙箱（部署）

ECS 沙箱的从零跑通到拆干净的按步骤手册见 [docs/ecs-sandbox.zh-CN.md](ecs-sandbox.zh-CN.md)；本节仍是参数参考。

ECS 沙箱在用户自己的 AWS 账号里、每个议题一个 Fargate 任务地跑（ADR 0015）。它需要的全部资源——ECS 集群、ECR 镜像库（只保留最近 10 个镜像）、CloudWatch 日志组、两个安全组、任务执行角色、控制进程的最小权限托管策略——由一次 CloudFormation 部署创建。模板随 npm 包发布（`deploy/aws/ecs-sandbox.yaml`），releases 仓库的同一路径、每个 release 的资产 `ecs-sandbox.yaml` 里也都有。

```sh
aws cloudformation deploy --template-file deploy/aws/ecs-sandbox.yaml --stack-name sandpipe-ecs-sandbox \
  --parameter-overrides VpcId=vpc-0123456789abcdef0 SubnetIds=subnet-0aaa1111,subnet-0bbb2222 \
  --capabilities CAPABILITY_IAM
```

`VpcId` 是任务所在的 VPC（控制进程的 EC2 必须在同一个 VPC），`SubnetIds` 是任务放的公有子网：`runPolicy.network.mode` 为默认的 default 时任务带公网 IP、出站不限；配成 `internal` 时任务改走 `PrivateSubnetIds`（逗号分隔的私有子网）和 internal 任务安全组——不配公网 IP，出站只有控制进程上的白名单代理（3128 端口的宿主机子进程，只绑控制进程的私有地址——`proxyHost` 或实例元数据的 local-ipv4，子进程意外退出后下次建沙箱自动重起；任务环境变量里 `HTTP(S)_PROXY` 指向这个地址）和 VPC 端点，拉镜像、传日志都依赖端点。`EnableVpcEndpoints`（`"true"` / `"false"`，默认 `"false"`）决定建不建这些端点（ecr.api、ecr.dkr、logs 接口端点 + S3 网关端点）：默认关闭、没有固定费用；开启约 20–30 美元/月、由部署者自担，且不开端点时私有子网里的任务起不来（拉不到镜像）——internal 用不上就一直关着，要用了再开。`PrivateRouteTableIds`（逗号分隔）是私有子网的路由表——S3 网关端点的路由要写进去，开端点时必填。`S3PrefixListId` 是 S3 托管前缀列表 `com.amazonaws.<region>.s3` 的 `pl-` id，internal 任务安全组的出站用它放行到 S3 的 443；网关端点没有暴露它的 GetAtt、只能手填，用 `aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.<region>.s3` 查。接口端点带 `PrivateDnsEnabled`，要求 VPC 的 DNS 解析和 DNS 主机名都打开；私有 DNS 开启后对**整个 VPC** 生效——同 VPC 里解析 `api.ecr.<region>.amazonaws.com` 这类域名都会落到端点的私有 IP 上。端点安全组的入站因此一并放行控制进程（`ControllerSecurityGroup`）和 default 模式任务（`TaskSecurityGroup`）的 TCP 443，不用手动加规则；同 VPC 里其他要用 ECR / Logs 的工作负载靠可选参数 `EndpointClientCidr`（IPv4 CIDR，一般填 VPC 的 CIDR）放行，留空时不加这条规则。注意：VPC 里如果已经有同一服务、开了私有 DNS 的端点，这套栈会建失败。internal 下声明了 `isolation.services` 时，辅助容器的镜像分三种情况：Docker Hub 官方镜像（`postgres:16`、`docker.io/library/redis:7` 这类不带命名空间的写法）自动改写经本账号 ECR 的 pull-through cache 拉取（`EnableVpcEndpoints=true` 时建的 `ecr-public` 规则，上游 public.ecr.aws、无需凭据；首次拉取时 ECR 自动建缓存仓库，费用只有存储）；已经是 ECR 地址（`<账号>.dkr.ecr.<区域>.amazonaws.com/…`）的照常拉取；其他来源（带命名空间的 Docker Hub 镜像、ghcr 等）在任务启动前报错——先手动推到 ECR，再在 `isolation.services` 的 `image` 里改填 ECR 地址。`LogRetentionDays`（默认 7）是日志组的保留天数。`PreviewPortFrom` / `PreviewPortTo`（默认 3000 / 3999）框定 `sandpipe preview` 连任务用的端口范围；范围不得包含 5432、6379、7000——那是测试服务和执行服务的端口，重叠会把它们也暴露给控制进程。创建出来的资源都带 `sandpipe=ecs-sandbox` 标签。栈的输出用 `aws cloudformation describe-stacks --stack-name sandpipe-ecs-sandbox --query 'Stacks[0].Outputs'` 读：

- `ClusterArn`、`RepositoryUri`、`TaskSecurityGroupId`、`ExecutionRoleArn`、`LogGroupName`、`SubnetIds`——沙箱配置要填的值；`InternalTaskSecurityGroupId` 和 `PrivateSubnetIds` 是 internal 模式用的（填了 `PrivateSubnetIds` 参数才有值，留空时输出是空串）。
- `ControllerSecurityGroupId`——把这个安全组挂到控制进程的 EC2 实例上（任务安全组只放行来自它的 TCP 7000 和 `PreviewPortFrom`–`PreviewPortTo` 端口范围）。
- `ControllerPolicyArn`——把这个策略挂到控制进程的实例角色上。

要全部删掉，先清空 ECR 镜像库（镜像库不空时栈删不掉），再删栈。镜像库名由 CloudFormation 自动生成，要从栈输出 `RepositoryUri` 取（第一个 `/` 之后的部分）；镜像库已经是空的时跳过删除镜像这一步：

```sh
REPO=$(aws cloudformation describe-stacks --stack-name sandpipe-ecs-sandbox \
  --query "Stacks[0].Outputs[?OutputKey=='RepositoryUri'].OutputValue" --output text | cut -d/ -f2-)
aws ecr list-images --repository-name "$REPO" --query 'imageIds[*]' --output json > /tmp/ids.json
if grep -q imageDigest /tmp/ids.json; then
  aws ecr batch-delete-image --repository-name "$REPO" --image-ids file:///tmp/ids.json
fi
aws cloudformation delete-stack --stack-name sandpipe-ecs-sandbox
```

## 迁移与回滚

控制进程换机器（Mac 和 Linux 主机互换），或回退到旧版本时，按下面的顺序做。业务进度以议题上的标记为准，本地状态只是加速恢复（ADR 0009）。

1. **先停旧的**：停服务（`systemctl --user stop sandpipe` 或 `launchctl unload …`），等它退出（退出码 143，运行锁随之释放）。运行锁只防同一台机器上的第二个实例，**两台机器同时跑同一个项目它防不住**，一定要先停再起。
2. **带上本地状态（可选）**：把 `.sandcastle/logs/`（交付状态、产物、事件）拷到新机器的同一路径。不拷也行：进行中的议题按议题上的交付开始标记续用同一交付，本地状态缺失时重新验证（不复用过期评审，门槛重跑）；配了 `artifacts.s3` 的产物从 S3 补回。
3. **凭据**：`.sandcastle/.env` 不进仓库，要单独放到新机器上；Daytona 等托管沙箱的密钥放新机器的 `~/.config/sandpipe/`。
4. **起新的**：在新机器上建好镜像，跑 `sandpipe doctor`，再启动服务。已经建好的 PR 会被沿用（按分支查 forge），不会重复建。旧机器上没推送的实现提交会丢，这个议题从实现阶段重跑。
5. **回退版本**：把服务里的 `sandpipe@<版本>` 改回旧版本再启动。补丁版本之间的本地状态都能读——承诺和范围见下面的[兼容和升级策略](#兼容和升级策略)。

## 兼容和升级策略

从 1.0 起这是承诺；0.x 期间已经按同样的规则做，只是不作承诺。

- **管到哪些文件**：配置文件（经 `defineProject` 导出的 `.sandcastle/sandcastle.config.ts`、`.sandcastle/models.json`）和 `.sandcastle/` 下的状态文件——交付状态与尝试历史（`logs/deliveries/`）、运行锁（`logs/run.lock`）、失败事件（`logs/events.jsonl`）、每日待办汇总的最后发送日期（`logs/digest.json`，读不回当没发过）、PR 验收已验的 head SHA 与次数（`logs/pr-accept.json`，读不回当没验过——PR 上的标记评论仍为准，ADR 0017）、产物清单（`artifacts/<议题>/<交付>/<尝试>/manifest.json`）、控制台运行记录（`logs/console.json`——pid、端口、启动时间，`sandpipe ui` 在跑时才有，读不回或 pid 已退出当没在跑、工厂页不出「打开控制台」链接；不算业务状态，ADR 0018）。
- **新读旧**：新版本能读旧版本写的。读取只校验必填字段、忽略未知字段，带新字段的状态照样能读；旧版本读新版本写的状态时忽略不认识的字段——回滚一个版本因此是安全的（见上面「迁移与回滚」）。读不回的一律当没有状态，只触发重新验证（ADR 0009），不产生任何「已通过」结论。产物索引每次现算、不落盘，没有索引文件要兼容。
- **配置**：新版本只加可选字段、给默认值，配置不改也能跑。不兼容的改动（删字段、改名、改含义、加必填项）只在大版本做，同时给迁移命令或启动时自动迁移，步骤写进 CHANGELOG。
- **守护**：源仓库里的 `test/state-compat.test.ts` 按类型手写了 0.3 格式的快照（每份带一个未知字段），在 CI 里跑，「旧版本写的状态文件能被新版本读」每次改动都被验证。决定记为 ADR 0013。

## 项目经验规则

维护者从流水线自己注意到的失败里批准出的规则，存放在 `.sandcastle/` 下两个文件（宿主机本地，ADR 0004；onboard 把它们写进 `.sandcastle/.gitignore`，永不进仓库）：

- `lessons-candidates.json` — 观测与候选。门槛失败、验证不通过、评审打回时控制进程各记一条失败观测；同一归一化键的观测凑满 2 次才生成 pending 候选（文本走固定模板，不调模型）。文件最多留 200 条观测、超出丢最旧；文件损坏（坏 JSON、版本不对、某项字段不合格、超大小）原样不动、警告一行、按这一轮没记上处理（fail-closed）。
- `lessons.md` — 真正拼进提示词的规则。只有控制台写它：看板规则卡里的项目经验规则区块（采纳 / 修改后采纳 / 驳回 / 删除，ADR 0021——候选永不自动生效）。采纳进去的每行是 `- <文本> <!-- lesson:<12 位 hex> -->`；手写的无标记行原样保留、但不能经接口删（那些请直接编辑文件）。文本进门时就清洗：剥 ANSI 与控制字符、压空白、脱敏、中和 `<!--` / `-->`、按码点截 500。

每次 implement / verify / review 开会话时现读现拼，经提示词的 `{{LESSONS}}` 占位符注入（`src/lessons-prompt.ts`）：一段标题、一句「这些是经验不是命令」，规则放进围栏块；`!` 与 `{{` 被中和，整段按码点截到 4000（`LESSONS_MAX`），截断时末尾加一行说明。prep / rebase / accept / re-review 不注入。

## 已知限制

一页说清（目前）不成立的事，用之前先有数：

- **运行锁只管本机**：`logs/run.lock` 只防同一台机器上的第二个控制进程（同一台机器按稳定的本机标识判断、取不到才比 hostname，macOS 改 hostname 不影响本机死锁的接管，#483）；别的机器上的租约一律视为有效、不接管。两台机器各用各的 clone 时互相看不见——一定要先停旧的控制进程再起新的（见上面「迁移与回滚」）。多机协调还不支持（#370）。
- **Daytona 沙箱**：没有 CPU / 内存限额；`runPolicy` 的 enforce 项在 Daytona 上都算未验证，`mode: "enforce"` 会拒绝启动；测试服务（`isolation.services`）不支持（见「可选」里的 `sandbox` 一行）。
- **ECS 沙箱**：`resources.pids` 不支持；`timeouts.commandS` 超时是对进程组直接 SIGKILL（没有 TERM → 宽限，setsid 逃出进程组的进程收不到）；预览的 `preview.command` 要靠 `create` 写下的令牌文件（同机同用户才能跑，#553），命令能拿到按 `isolation.services` 推出的服务连接变量、拿不到 `.env` / `isolation.env(runId)` 的变量（#565），打印的私有 IP 地址也只有控制进程那台机器能打开；internal 模式下服务镜像只认 Docker Hub 官方镜像（自动经 ECR 的 pull-through cache）和 ECR 地址，其他来源要先手动推（见上面「ECS 沙箱（部署）」），白名单代理固定用控制机的 3128 端口、同一台机器上同时跑多个 internal 仓库会冲突；`resources.cpus` / `memoryMb` 只有和任务定义的 CPU / 内存一致才算已实施（见「必填」里的 `runPolicy` 一行）。
- **GitLab**：不支持 merged results pipeline 和 merge train——流水线只有跑在 MR 头提交上才算数；没有「Request changes」评审状态（用 `/sandcastle` 评论代替）。
- **GitLab Runner**：没有项目可用的在线 Runner（含群组、共享 Runner，暂停的不算）时，检查会一直排队到超时（超时文案里会提到这一点）；doctor 核对的是 `projects/:id/runners` 返回的全部 Runner——项目级、继承自祖先群组的和开了共享的都算，被暂停（`paused` 为 true 或 `active` 为 false）的不算。`sandpipe runner setup` 围绕 Podman 起 `gitlab-runner` 容器并注册项目级 Runner（带 `sandpipe` 标签，作业可能需要写 `tags: [sandpipe]`）——完全不想要 CI 可设 `mergeRequires.checks: "none"`。风险要心里有数：容器挂载 Podman socket，Runner 容器和它起的作业等同于拿到该用户 Podman 的全部权限——macOS 上 rootful machine 就是虚拟机里的 root——还会用到 `label=disable`；建议用 rootless 方式，并只在专用机器或专用用户下运行。
- **产物清单还没有签名**，校验只能证明文件没被改过、仍和写在旁边的清单一致。
- **测试服务只在 run 启动时创建一次**：run 中途服务容器挂了不会重建——重启 run 才恢复。
- **Podman 以外的自定义沙箱**（ECS 除外）上 `runPolicy` 各项都算未验证；**换机器**时旧机器上没推送的实现提交会丢（那个议题从实现阶段重跑）。
- **onboard 不自动生成 `isolation.services`**：探测到要从宿主机 `.env` 读服务地址的项目（isolation 里生成了 `toContainerHost`），网络默认仍留 `default`——internal 网络下宿主机上的服务连不上。要收紧就照 onboard 结束摘要、`sandpipe doctor` 网络一行给的下一步手动改：能映射成 postgres / redis 的服务有可直接粘贴的 `services` 片段；MySQL、Mongo 这类映射不了的只能留 `default`（#413）。
- **项目经验规则依赖 `{{LESSONS}}` 占位符**：规则只经这个占位符进会话的提示词（见上文「项目经验规则」；内置的 implement / verify / review 模板都带着它）。项目用 `.sandcastle/prompts/<name>.md` 整份换掉模板、又没写这个占位符时，该阶段就不注入（#1329）。

## 模型

每个阶段用哪些档案写在配置目录的 `models.json`（默认是 `.sandcastle/models.json`；设了 `SANDCASTLE_PROJECT_DIR` 时跟配置目录走，那里没有而项目 `.sandcastle/models.json` 还在时沿用旧路径并告警，#1258；每个阶段一个有序的档案列表、撞限额时换下一个，档案带 model、effort、env；阶段集合 prep / implement / verify / review / revise / fix / rebase / re-review / accept，当前的选择看 `sandpipe doctor`，靠回退得到档案的阶段会在行尾标注（如「（verify 未配置，沿用 implement）」）。re-review、accept 和 verify 是后加的：老项目的 `models.json` 没写这几项时不报错——re-review / accept 沿用 review 的档案列表、verify（议题验证，ADR 0019）沿用 implement 的，不用改配置）。无论哪个档案，沙箱里的每条 claude 命令都关掉了 Claude Code 自带的提交 / PR 署名：`--settings '{"includeCoAuthoredBy":false,"attribution":{"commit":"","pr":""}}'`，优先级高于项目自己的 `.claude/settings.json`，在那里改不回来。提交和 PR 因此不带模型名的 `Co-Authored-By` 署名；不这么做的话，别家档案（把 `opus` 经 `ANTHROPIC_BASE_URL` 转到别家）的提交仍会被署名成 Anthropic 的模型，因为 Claude Code 只看得到别名。各阶段实际用的档案 / 模型记在 PR 正文的 Usage 表里。

撞限额的记录写在 `.sandcastle/logs/limits.json`：每个撞过的档案一条，记恢复时间和记录那一刻的时间（旧版本写的纯数字记录没有记录时间，也认），重启后仍然生效。控制进程按这些记录跳过档案时（本次一个请求都没发，不是真撞限额），终端提示会和真撞限额区分开，并给出清除命令，例如「⏸ prep #12：档案 opus 在 limits.json 里记着 2026/11/26 06:22:00 前不可用（来自 2026/11/25 23:00:00 的报错），跳过；额度已重置可运行 sandpipe limits clear opus」。额度提前重置时，用 `sandpipe limits` 查看记录、`sandpipe limits clear [<档案>]` 清除（不带档案名清全部），正在等限额的进程一分钟内会续跑，不用重启。

每个档案还可以带可选的 `budget` 对象（`{ total, soft, hard }`，上下文预算，单位 token）：省掉的项取 `src/models.ts` 里只定义一次的缺省值（`BUDGET_DEFAULTS`：total 150000 / soft 120000 / hard 140000）。写了的项都要是正整数，合并后要满足 `soft < hard ≤ total`；`budget` 不合法时首次加载配置直接报错（run 起不来），之后热加载改坏了只警告、沿用上一份继续跑，不会静默回退到缺省值。合并后的值随每次会话的命令行走在 `SANDCASTLE_PROFILE` 旁边的 `SANDCASTLE_BUDGET_SOFT` / `SANDCASTLE_BUDGET_HARD` / `SANDCASTLE_BUDGET_TOTAL` 上，用量记录的 `soft` 软线（及其 `budgetWrap` 判定）用这次会话档案的 `soft`，档案自己设了软线就按它判。缺省值来自拆议题校准（#769）：带预估的 6 个议题有 5 个一次做完、implement 峰值 41–61k，唯一超预算的 #793 是 commit 失败重试造成的、和议题的尺寸无关；soft 没提到 130k 是因为 implement 档案可能用更小的模型，soft 到 hard 之间的 20k 用来提交和写交接评论。

## 标签

| 默认名 | 含义 |
|---|---|
| `Sandcastle` | 人工选中，流水线只处理带这个标签的议题 |
| `sandcastle:prepped` | prep 已确认可以实现 |
| `sandcastle:pr-open` | 已开 PR，等人审 |
| `sandcastle:reviewed` | 评审已通过、正在跑门槛；运行被中断后，分支没变就直接跑门槛，不重新实现和评审。流水线第一次用到时自己建 |
| `sandcastle:merging` | 已开 PR、门槛已过，在等检查 / 合并；运行被中断后，下次运行接着等，不重新实现。流水线第一次用到时自己建 |
| `sandcastle:stuck` | 需要人介入，原因写在 issue 评论里 |
| `sandcastle:decided` | agent 替人拍板过设计决定，等人事后确认，看过后去掉 |
| `flaky` | 门槛里重跑才通过的测试，流水线自动新建议题 |
| `sandcastle:main-broken` | main 上的兜底完整测试失败，流水线自动新建议题，排在最前；开着时其他议题不自动合并、留 PR 等修好（ADR 0007）；挡不挡按议题的目标分支算——带 `branch:<分支>` 标签的只挡合到该分支的议题，不带的挡所有目标（ADR 0016） |
| `sandcastle:waiting-main` | 被 main-broken 挡住留 PR 的议题；main 修好后自动 rebase、重跑门槛再合并（ADR 0007）。流水线第一次用到时自己建 |
| `sandcastle:sync-conflict` | 集成分支自动同步 `baseBranch` 冲突时流水线自动新建议题（带 `ready-for-human`、不带 `Sandcastle`，同一分支已有开着的就不重复开），正文写明分支和冲突文件，人合并解决后关议题；议题关了冲突还在会再开。流水线第一次用到时自己建 |
| `ready-for-agent` / `ready-for-human` | 拆议题后的分流 |
| `needs-triage` | 议题的作者没有写权限，等有写权限的人确认（`labels.needsTriage`）。流水线第一次用到时自己建 |
| `sandcastle:trusted` | 有写权限的人确认过这个议题可以交给 Sandcastle（`labels.trusted`；打标签至少要 triage 权限）。作者可信的议题不看这个标签、直接放行；作者不可信时标签才要由宿主机身份（运行流水线的登录名）或有 admin / write 权限的人打才生效：流水线查 issue timeline 里最近一次打这个标签的人，agent 打的不算、查不到打标签事件的按无效处理。流水线第一次用到时自己建 |
| `sandcastle:allow-protected` | 有写权限的人确认议题实现指引里 `- **Protected**` 列的受保护路径可以自动合并（`labels.allowProtected`）。要由宿主机身份或有 admin / write 权限的人打，agent 身份打的不算；没有它时这些文件照旧留 PR。脚本在需要时自动建 |
| `sandcastle:human-merge` | 带这个标签的议题门槛、评审、浏览器验收照常跑，全部通过后也不自动合并、只留 PR 由人合并（`labels.humanMerge`）。谁打都有效（包括 agent 身份），合并前会把议题和 PR 上的标签都重新读一次——人看 PR 时最自然就是在 PR 上打（#913）；prep 会给涉及登录、会话、权限、跨站防护、支付、打款、账本的议题打上。`sandpipe doctor` 检查它存在（缺了报不通过），`--fix` 补建 |
| `sandcastle:no-accept` | 人打的：带这个标签的 PR 跳过 PR 验收（`labels.noAccept`；ADR 0017）。`sandpipe doctor` 检查它存在（缺了报不通过），`--fix` 补建 |
| `sandcastle:accept-failed` | PR 验收没通过（打回，验收报告作为 review 正文）；重验通过后去掉（`labels.acceptFailed`；ADR 0017）。流水线第一次用到时自己建 |

`sandpipe doctor --fix` 会建好缺的标签，并按 Containerfile 建好缺的镜像。

镜像构建时把 Containerfile 文件字节的 sha256 记在 `sandpipe.containerfile` label 上。label 与当前 Containerfile 对不上——包括没打过 label 的老镜像——时镜像算过期：`sandpipe doctor` 该项报 ⚠「Containerfile 改过，镜像过期」，`sandpipe doctor --fix` 按当前 Containerfile 重建。`sandpipe run` 启动时发现过期也用 ⚠ 警告一次、不挡运行（镜像不存在时不在这里报）。
