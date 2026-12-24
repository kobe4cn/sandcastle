# agent 与宿主机身份分离：agent 不算可信作者，标记只认宿主机

## 背景

流水线里的 agent（implementer、reviewer、prep）在沙箱里拿着能访问本仓库的 token 干活：读议题和评论、写提交，也能发评论、打标签（有 triage 权限的 token 就够）。在这之前，编排器把「机器人账号」一律当可信作者：bot 开的议题不查权限直接开工，bot 写的评论标记（评审已过、reprep、限额等待）照采，`sandcastle:trusted` 标签只要在议题上就生效、不问是谁打的。

这等于让 agent 自己给自己背书：被提示词注入的 agent 可以自己开一个议题（或在自己那个议题上打 `sandcastle:trusted`）、自己评论 `sandcastle:reviewed@SHA` 绕过评审，编排器都认。宿主机和 agent 用的是两个身份，但判定里没区分（#185）。

## 决定

- **agent 和宿主机身份分离（#188）**：宿主机用 GitHub App 私钥签只限本仓库的安装 token，每个 agent 会话从 stdin 拿新签的一个，替代原来全站共用的 `.env` GH_TOKEN；私钥和 token 不进容器。配置 `agentApp`（appId / installationId / privateKeyPath / botLogin）和 `agentLogin`（agent 在平台上的登录名）。
- **评论标记只认宿主机（#189）**：编排器读的评论标记（评审已过、reprep、限额等待）只认宿主机身份（`Forge.viewerLogin()`，宿主机 CLI 当前登录名）写的；代拍板（`<!-- sandcastle:decided -->`）是 agent 写的，另认 `agentLogin`（连同 `name[bot]` / `app/name` 写法）。其他可信作者写的不再采纳。
- **例外：review 的代拍板评论由编排器代发（#268 决定 1-a，#311）**：review / re-review 会话不再自己写 forge，代拍板改成在输出里给 `<decided>…</decided>` 块，每轮结束后由编排器代发成 `<!-- sandcastle:decided -->` 开头的 issue 评论。身份二选一：配了 `agentApp` 且 forge 支持时用 `commentIssueAs` + 安装 token 发，身份仍是 agent，decidedBodies 照认，正文不用转义；没配 `agentApp`、forge 不支持（GitLab）或取 token 失败时退回宿主机身份 `commentIssue` 发，此时正文里**开头标记之后的所有 `<!--`** 一律转义成 `&lt;!--`（`src/review-decided.ts` 的 decidedComment）——宿主机写的评论会被当成宿主机标记的来源，不能让会话输出的正文夹带 `REPREP_MARK` / `LIMITED_MARK` 之类的 HTML 注释，转义所有 `<!--` 连 `parseReviewed` 和交付标记的首行匹配也一并挡住。只为这一种评论破例，agent 的其他写操作不因此放宽。
- **agent 不算可信作者，trusted 标签查是谁打的（#190）**：`createTrust` 先判 agent 身份（`isAgentLogin`，剥掉 `app/` 前缀和 `[bot]` 后缀再比），命中恒不可信，其他 bot 照旧可信。`agentLogin` 开的议题、写的评论（包括 PR 上的 `/sandcastle` 和 Request changes）都不算可信作者。作者可信的议题不看 `sandcastle:trusted`、直接放行（#197）；作者不可信时才查 issue timeline 里最近一次打这个标签的人（`Forge.labelActor`），只有宿主机身份或有 admin / write 权限的人打的才生效（`labelActorOk`）；bot 和 `trustedAuthors` 都不另算数，agent 打的不算，timeline 里没有这个标签的 labeled 事件按无效处理（fail-closed）。

## 考虑过的方案

- **给 agent 的 token 去掉写权限，从根上禁掉**：否决。agent 要写评论（进度、代拍板）、改议题正文（勾验收清单、登记拆议题），只读 token 做不了这些；换成「编排器代写」要传全部内容出沙箱，得不偿失。唯一的例外是 review 的代拍板评论（见「决定」）：它只有几行、结构固定，代发不用把全部内容传出去，所以只对这一种评论开口子。
- **trusted 标签看打标签时的 `author_association`**：否决。它区分不了只读协作者和有写权限的人，也认不出 agent 的 App 身份；timeline 的 labeled 事件直接带 actor，查真实权限更准（和 #64 同一个理由）。
- **把 agent 登录名放进 `trustedAuthors` 的反面（黑名单）**：否决。可信作者的判定散成两份名单容易漏配；agent 是编排器自己配置的身份，直接写进判定（`agentLogin` 一配就生效），不依赖人记得维护名单。

## 后果

- agent 开的议题从此会被挡住：打 `needs-triage` 等人确认，要宿主机或有写权限的人打 `sandcastle:trusted` 才放行。这是故意的：被注入的 agent 不能自己造议题再自己调度。例外是 prep 拆出的子议题（#196 的要求、#198 实现）：prep 会话结束后，宿主机重新读父议题的 `## Split into`，给每个 open、作者是 agent 身份、`## Parent` 指回父议题的子议题用自己的身份打 `sandcastle:trusted`——前提是父议题在这次 prep 前已通过可信判定（`holdUntrusted` 没挡），背书规则是议题正文明确要求的，不是编排器自己放宽。
- 作者不可信、又带了 `sandcastle:trusted` 的议题才查一次 issue timeline（作者可信的直接放行、不查，#197；`needsHold` 的 `labelOk` 惰性调用）；查不到 labeled 事件按无效处理、挡住，议题会被打 `needs-triage` 等人重打标签。
- `Forge.labelActor` GitHub 和 GitLab 都实现了（#192）：GitHub 查 issue timeline 的 labeled 事件，GitLab 查 resource_label_events 的 add 事件，都取最近一次的 actor。自定义 forge 没实现时才照旧放行（`labelActor` 为 undefined 视为有效）。
- agent 能拿到 token，仍能绕过过滤自己读全部评论（见 ADR 0006）；这一层管的是编排器信什么，不是 agent 能看什么。
- ADR 0006 里「机器人账号是可信作者」一条、「带 `sandcastle:trusted` 的议题不再查作者」的说法从此要按本篇理解（#197 起每个议题都先查作者：可信放行，不可信才看标签是谁打的）。
- 判定顺序换成先查作者、再看标签（#197）后，`holdUntrusted` 里两步查询（查作者权限、查标签是谁打的）失败时的日志按失败的步骤分开写明，照旧 fail-closed 挡住。
