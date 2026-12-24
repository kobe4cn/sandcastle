# 浏览器验收拆到 verify 阶段，revise 后自动重做

## 背景

implement 一次会话要写代码、跑测试、做浏览器验收、沉淀 e2e、写验收说明，可拆议题时只按写代码的量估大小。一个接入项目近 4 天的数据：implement 上下文峰值中位数 105.6k，62% 的会话超过 SOFT 线 100k；不少议题的最后一次续接会话只是为了跑 e2e、写验收说明，开局还得把议题和改动重读一遍（#767）。ADR 0005 定下「验收之后又改了页面就作废截图、不自动重做」，当时是因为重做需要另开会话、起 dev server，成本高。

## 决定

- **新阶段 verify，跑在 implement 和 review 之间**：implement 做到 typecheck 和相关单测通过就输出 COMPLETE。verify 开全新会话，只读议题和 diff，负责浏览器验收（截图 + `RESULT.md`）、沉淀 e2e 用例，并整份重写验收说明。review 照旧看截图、给逐条浏览器结论。
- **只对页面议题跑**：项目开了浏览器验收，并且议题里有 `**Browser check**`，或者 implement 的 diff 命中 `browser.pagePaths`。其余的议题跳过 verify，验收说明由 implement 写。
- **不改产品代码**：verify 只能写、改它自己沉淀的 e2e 用例。验收不通过（含到上下文线时标「未验」的项）就开 revise，以 RESULT 里的 ❌ 项为修改意见，改完重跑 verify。这个循环单独计数，`verifyMax` 默认 2，用完照常开 PR、留给人；browser-gate 本来就会挡住自动合并。
- **revise 改了页面就重跑 verify**：部分推翻 ADR 0005。`browserAt` 改在 verify 结束时记录；评审打回后的 revise 改到 `pagePaths` 时先重跑 verify，再进下一轮评审。门槛之后的 fix、rebase 补救改了页面仍按 0005 处理：截图作废、留给人，不在门槛之后再开循环。
- **e2e 不和门槛合并**：verify 只单跑新沉淀的 spec，门槛照旧跑整套。门槛是合并前的最终事实，不拿 agent 会话的结果替代。
- **配置**：`models.json` 的 `phases.verify` 没配时回退到 implement 的档案列表，凭据和 implement 相同。上下文 hook 给 verify 单独写收尾文案，SOFT/HARD 沿用 100k/130k。

## 考虑过的方案

- **verify 自己修问题**：否决。会变成第二个 implement，上下文问题又回来了。「小问题自己修」也很难划清边界。
- **verify 放在 review 之后**：否决。review 的浏览器结论和「缺 Playwright 测试就打回」都依赖 verify 的产出。
- **和评审打回共用 `reviseMax`**：否决。verify 用掉次数后，评审就没得打回了。
- **每个议题都跑 verify**：否决。纯后端议题只多花一次会话和一次排队。
- **门槛之后的 fix 也重做验收**：暂缓。门槛之后再开循环会拖长合并路径，先留给人。

## 后果

- 页面议题每次交付至少多一次会话，但 implement 不用再为验证开续接会话；verify 可以单独配便宜的档案。
- 评审打回后改了页面的议题不再一律留给人，重跑 verify 通过就能自动合并。
- 拆议题时只按写代码的量估大小，这条成立了。
