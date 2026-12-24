# ADR 索引

按编号只追加。

- [0001 补项目知识只在 onboard 阶段做](0001-project-docs-only-at-onboard.md)
- [0002 自动合并要门槛加 forge 检查都通过](0002-merge-requires-forge-checks.md)
- [0003 受保护路径挡自动合并](0003-protected-paths.md)
- [0004 自举：运行版本与被改代码隔离](0004-self-hosting-version-isolation.md)
- [0005 浏览器验收之后改了页面，截图作废](0005-browser-check-staleness.md)
- [0006 议题的来源只认可信作者](0006-trusted-ticket-sources.md)
- [0007 main-broken 议题开着时其他议题不自动合并](0007-main-broken-holds-merge.md)
- [0008 决定沙箱边界的代码受保护](0008-sandbox-boundary-protected.md)
- [0009 交付状态分层：业务进度以 forge 为准，运行时状态放本地](0009-delivery-state-layering.md)
- [0010 agent 与宿主机身份分离：agent 不算可信作者，标记只认宿主机（例外：review 的代拍板评论由编排器代发）](0010-agent-forge-identity.md)
- [0011 测试服务：网络、归属与回收](0011-test-services-network-and-ownership.md)
- [0012 隔离威胁模型：承诺的边界与不承诺的](0012-isolation-threat-model.md)
- [0013 状态与配置兼容：1.x 内向后兼容，不兼容改动只在大版本](0013-state-and-config-compatibility.md)
- [0014 多人同仓库：控制进程的范围与认领](0014-multi-controller-scope-and-claim.md)
- [0015 ECS Fargate 沙箱：每个议题一个任务，控制进程在同一 VPC](0015-ecs-fargate-sandbox.md)
- [0016 议题的目标分支：标签 > 配置规则 > baseBranch](0016-ticket-target-branch.md)
- [0017 PR 验收：只读评估与自动合并的条件](0017-pr-acceptance.md)
- [0018 控制台：只监听本机、不保存状态、不加依赖](0018-console.md)
- [0019 浏览器验收拆到 verify 阶段，revise 后自动重做](0019-verify-phase.md)
- [0020 控制台第二期：人工决定、通知分级与多目标推送、编辑范围](0020-console-v2.md)
