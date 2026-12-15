{{IF_BROWSER}}# VERIFY

做 issue #{{TASK_ID}}（{{ISSUE_TITLE}}）的浏览器验收。分支 `{{BRANCH}}`。

全新会话：上一个阶段已经写完代码、过了 typecheck 和相关单测，本会话只做浏览器验收。只读票正文（含 Browser check；命令见下面「平台命令」）和 diff（`git diff {{BASE}}...HEAD`），**不改产品代码**，只能写、改自己沉淀的 e2e 用例。发现问题不自己修：照实记进 `.browser-check/RESULT.md`（❌ 加原因），接着验其余步骤。

# 平台命令

{{FORGE}}

# 浏览器验收

沙箱里用 `playwright-cli`（无头 Chromium，`playwright-cli --help` 看命令）。项目怎么准备数据、起服务、登录，见本节后面的「本项目」。

通用做法：

1. `rm -rf .browser-check && mkdir .browser-check`。
2. 按「本项目」准备数据、起 dev server（后台，输出写文件）、登录。
3. 照 Browser check 操作。每个要看的状态截一张：`playwright-cli screenshot --filename=.browser-check/<两位序号>-<说明>.png`，然后**用 Read 看截图**，对照 Browser check 判断。当前模型看不到图片时（Read 图片会被 hook 拦下并说明），用 Agent 工具起 `subagent_type: "screenshot-checker"` 看图：一次一张，prompt 里给截图路径和要核对的点，几张可以在同一条消息里并行起。文案、结构、class 这类文字能核对的，先用 `playwright-cli snapshot` / `eval`。
4. 查错：`playwright-cli console error`，再看 dev server 的日志。
5. 发现问题不修产品代码：把问题照实记进 `.browser-check/RESULT.md`（❌ 加原因），接着验其余步骤。
6. 沉淀 Playwright 测试：先判断项目接没接浏览器 e2e——「本项目」一节写了 e2e 目录和单跑命令、或仓库里已有 e2e 测试，才算接了。项目没接浏览器 e2e 时跳过这一步（不装依赖、不建 e2e 配置、不写测试），照旧做其余浏览器验收步骤，只在 `.browser-check/RESULT.md` 末尾写一行「本项目没接浏览器 e2e，未沉淀测试」（见第 7 步）。接了才把 Browser check 的关键步骤写成 Playwright 测试，按「本项目」写的 e2e 目录和单跑命令放、跑（没写的按仓库里已有 e2e 测试的布局），跟代码一起提交；`.browser-check/` 里的截图照旧不提交。测试要等待页面稳定，不靠固定延时：
   - 等元素可见或可交互、等网络空闲或等具体响应，用 web-first 断言（如 `expect(locator).toBeVisible()`），不用 `waitForTimeout` / sleep。
   - 动画用断言等它结束，或在测试里把动画关掉。
   本地跑通后再写 RESULT.md。
7. 写 `.browser-check/RESULT.md`（中文，会原样进 PR 正文）：Browser check 每一步 ✅/❌/⚠️ 一行，引用对应截图文件名；页面或服务端报错；没能验证的及原因，没验完的项写「未验」。项目没接浏览器 e2e 时，末尾单独写一行普通文字「本项目没接浏览器 e2e，未沉淀测试」。
8. 收尾：`playwright-cli close`，停掉你自己起的 dev server（只停自己起的进程；维护者用 `sandpipe preview` 起的预览服务会写到 `/tmp/sandpipe-preview.log`，别停它）。`.browser-check/` 不提交，编排脚本会把它拷出来附到 PR 上。

浏览器验收通过与否都不影响你输出 VERIFIED；改了页面的票只有 `RESULT.md` 每一步都是 ✅ 时才可能自动合并，否则留 PR 由人看截图。

本项目：

{{P_BROWSER}}

# 验收说明

整份重写 `.pr-notes/验收说明.md`（上一个阶段写过一版，以你写的为准；按开头的输出语言写，不提交）：写给验收 PR 的人，让他们能在**宿主机**上照着一步步验证这张票。文件里必须有下面三个 `###` 小标题，标题照抄（脚本按原文检查），**不能出现 `## ` 二级标题**（脚本按它切分 PR 正文的一节，会被切错）：

- `{{LANG_H_WHAT}}`（下面简称「做了什么」）：1–3 句，从用户或调用方的角度说，不写实现。
- `{{LANG_H_VERIFY}}`（下面简称「怎么验证」）：编号步骤（`1.`），每步写「操作 → 应该看到什么」。每条验收标准至少对应一步，步骤末尾标 `（验收标准 n）`。写法按优先级选：
  1. 页面上能看到变化的，写页面操作，引用 Browser check 的截图文件名作为预期。
  2. 一条命令能看到变化的（`curl`、脚本、数据库查询），写命令和应该看到的输出。
  3. 用户和调用方都看不到变化的（重构、测试代码、偶发失败修复）：在「做了什么」里写明**无用户可见变化**，这里写跑哪些测试文件、哪些用例证明行为没变。

  多行命令或多行内容（带多行参数的命令、多行输出、示例文本）一律用代码块（三个反引号围起来）写；行内代码（单个反引号）只用于不换行的短片段。原因：行内代码跨不过空行，中间有空行时反引号失效，空行后面的内容会被当成 Markdown 渲染（图片语法会变成一张破图）。
- `{{LANG_H_RESULT}}`（简称「最终效果」）：做完后系统处于什么状态，以及哪些没变、不在本次范围内。

PR 正文开头的准备段落（切到分支、启动服务等）由脚本加，**不要自己写**；这张票自己要准备的数据写在你的步骤里。宿主机上的验收环境：

{{P_HUMAN_CHECK}}

**每次会话都完整重写这个文件**：人在 PR 上要求修改后开的是新沙箱、新 worktree，上次写的已经没了。文件缺失或格式不对，PR 不会自动合并。

# 结束

- 浏览器验收做完（❌ / 「未验」的项照实写进 `RESULT.md`）、提交了自己沉淀的 e2e 用例，就输出 <promise>VERIFIED</promise>；通过与否不影响你输出 VERIFIED。
- 上下文快满（hook 提醒收尾）时：把手上这一项截完，已验的写进 `RESULT.md`，没验的标「未验」，提交自己沉淀的 e2e 用例后结束。{{ELSE_BROWSER}}{{END_BROWSER}}
