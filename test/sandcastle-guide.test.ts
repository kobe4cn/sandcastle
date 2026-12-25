import { afterEach, describe, expect, it } from 'vitest';
import { blockersOf, changedFiles as changedFilesWith, childrenParentMismatch, childrenToEndorse, expandOnly, flakyFailures, flakySignature, flakyEnvironmental, flakyTickets, flakyTriage, headings, idleSummary, lostHeadings, NEEDS_HUMAN_MARK, newlySplit, onlyTargets, parentCloseVerdict, parentMentions, parentOf, prepBrokeBody, prepErrorSummary, prepStuckQuestion, restoredBody, rerunPassedFiles, splitChildren, ticketEstimate } from '../src/guide.ts';
import type { ForgeComment } from '../src/forge.ts';
import { messages } from '../src/i18n.ts';
import crm from '../examples/duckdb_crm/sandcastle.config.ts';
import { setTermLanguage, termLanguage } from '../src/term.ts';

// 用 duckdb_crm 的只追加文件列表（test/CATALOG.md 等）跑原来的用例。
const changedFiles = (body: string) => changedFilesWith(body, new Set(crm.appendOnlyFiles));

const guide = (lines: string) => `## What to build\n\n改 \`app/x.ts:1\`。\n\n## Implementation guide\n\n${lines}\n\n## Blocked by\n\n- #1\n`;

describe('Sandcastle 指引里要改的文件 changedFiles', () => {
  it('一行一个 **Change**：去掉行号，括号说明与全角冒号也认，New / Reuse 不算', () => {
    const body = guide([
      '- **Change**: `app/.server/a.ts:10-20` `fn`：改这里。',
      '- **Change**（只改 import）：`app/.server/b.ts:3`',
      '- **New**: `app/.server/c.ts`：新模块。',
      '- **Reuse**: `lit(s: string)` 在 `app/lib/mapping-expr.ts:79`。',
    ].join('\n'));
    expect(changedFiles(body)).toEqual({ files: ['app/.server/a.ts', 'app/.server/b.ts'], fallback: false });
  });

  it('**Change** 下面缩进的子条目各算一个文件，回到顶层条目后不再算', () => {
    const body = guide([
      '- **Change**: `app/.server/pipeline/merge-engine.ts:140-157`：删六个导出。',
      '- **Change**（每个文件只改一行 import）：',
      '  - `app/.server/source-views.ts:14` `ident` → `../lib/mapping-expr`',
      '  - `test/pipeline/assertions.test.ts:12` `lit` → `../../app/lib/mapping-expr`',
      '- **Watch out**: 别动 `app/.server/pipeline/handlers.ts:12` 的其余 import。',
      '  - `app/.server/other.ts:1` 只是提一下',
    ].join('\n'));
    expect(changedFiles(body).files).toEqual([
      'app/.server/pipeline/merge-engine.ts',
      'app/.server/source-views.ts',
      'test/pipeline/assertions.test.ts',
    ]);
  });

  it('只追加的索引文件不算冲突：与代码文件并列时被过滤，全是它们时为空且不走兜底，兜底分支同样过滤', () => {
    const body = guide([
      '- **Change**: `app/.server/a.ts:10-20`：改这里。',
      '- **Change**（各追加一行，冲突交给 rebase）：',
      '  - `test/CATALOG.md`：加一行。',
      '  - `test/README.md`：补一节。',
      '  - `CONTEXT.md`：补一条。',
      '  - `docs/adr/README.md`：索引加一行。',
    ].join('\n'));
    expect(changedFiles(body)).toEqual({ files: ['app/.server/a.ts'], fallback: false });
    // 有 Change 行就不走兜底（判断用过滤前的集合），哪怕全是索引文件
    expect(changedFiles(guide('- **Change**: `test/CATALOG.md`：加一行。'))).toEqual({ files: [], fallback: false });
    // 兜底分支同样过滤
    expect(changedFiles(guide('- `test/README.md:12`：补一节。'))).toEqual({ files: [], fallback: false });
  });

  it('一条 Change 都没有时兜底取 `path:行号` 引用（跳过 New / Reuse / ADRs / Tests），并标记 fallback', () => {
    const body = guide([
      '- `vitest.config.ts:55-57`：两项超时乘倍数。',
      '- `.sandcastle/main.ts:122-137` `testEnv()`：加一个环境变量。',
      '- **Tests**: 照 `test/pipeline/knowledge-aliases.test.ts:82` 跑一次。',
      '- **Reuse**: `app/lib/x.ts:9`',
      '- 验证：`npm run typecheck`；`CRM_TEST_TIMEOUT_SCALE=2 npx vitest run` 能跑。',
    ].join('\n'));
    expect(changedFiles(body)).toEqual({ files: ['vitest.config.ts', '.sandcastle/main.ts'], fallback: true });
  });

  it('没有指引、或指引里没有文件引用时为空；正文别处的路径不算', () => {
    expect(changedFiles('## What to build\n\n改 `app/x.ts:1`。\n')).toEqual({ files: [], fallback: false });
    expect(changedFiles(guide('- 照着做就行。'))).toEqual({ files: [], fallback: false });
  });
});

describe('预估大小 ticketEstimate', () => {
  // 一段带验收标准节的议题正文：guideLines 进 Implementation guide（最后一节，标记写在末尾，和真实议题一致），
  // ac 是 `## Acceptance criteria` 的原文，默认一未勾一已勾。
  // A ticket body with an acceptance-criteria section: guideLines goes into the Implementation guide (the last
  // section, marker at its end as in real tickets); ac is the raw `## Acceptance criteria` text, one unchecked and
  // one checked item by default.
  const ticket = (guideLines: string, ac = '- [ ] 第一条\n- [x] 第二条\n') =>
    `## What to build\n\n做什么。\n\n## Acceptance criteria\n\n${ac}\n## Implementation guide\n\n${guideLines}`;
  const changeLine = '- **Change**: `app/.server/a.ts:1`：改。';

  it('带标记：change 按 Change 行数、criteria 未勾与已勾都算、lines 读 Implementation guide 里的标记', () => {
    const body = ticket([
      '- **Change**: `app/.server/a.ts:10-20`：改这里。',
      '- **Change**: `app/.server/b.ts:3`：改那里。',
      '- **Watch out**: 注意。',
      '<!-- sandcastle:size lines=150 -->',
    ].join('\n'));
    expect(ticketEstimate(body)).toEqual({ change: 2, criteria: 2, lines: 150, kind: 'code', checks: 0, fallback: false });
  });

  it('不带标记时 lines 为 undefined，其余照常', () => {
    expect(ticketEstimate(ticket('- **Change**: `app/.server/a.ts:10-20`：改这里。'))).toEqual({ change: 1, criteria: 2, kind: 'code', checks: 0, fallback: false });
  });

  it('标记在别的节里不算：只有 Implementation guide 一节里的标记算数', () => {
    const inWhat = [
      '## What to build', '', '做什么。', '<!-- sandcastle:size lines=150 -->', '',
      '## Acceptance criteria', '', '- [ ] 第一条', '',
      '## Implementation guide', '', changeLine,
    ].join('\n');
    expect(ticketEstimate(inWhat).lines).toBeUndefined();
    // 议题末尾另起一节放标记同样不算（Implementation guide 一节到下一个 `## ` 为止）
    // A marker in a later section doesn't count either (the Implementation guide section ends at the next `## `)
    const afterGuide = [ticket(changeLine), '', '## Blocked by', '', '<!-- sandcastle:size lines=150 -->'].join('\n');
    expect(ticketEstimate(afterGuide).lines).toBeUndefined();
  });

  it('没有 Change 行时走兜底、fallback 为 true，change 是兜底认出的文件数', () => {
    expect(ticketEstimate(ticket('- `vitest.config.ts:55-57`：两项超时乘倍数。'))).toEqual({ change: 1, criteria: 2, kind: 'code', checks: 0, fallback: true });
  });

  it('appendOnly 文件不计数：CHANGELOG 这类只追加文件从 change 里去掉', () => {
    const appendOnly = new Set(['CHANGELOG.md']);
    const body = ticket([
      '- **Change**: `app/.server/a.ts:10-20`：改这里。',
      '- **Change**（各追加一行，冲突交给 rebase）：',
      '  - `CHANGELOG.md`：加一条。',
    ].join('\n'));
    expect(ticketEstimate(body, appendOnly).change).toBe(1);
    // 不传 appendOnly 时照常算 2 个
    // Without appendOnly both count
    expect(ticketEstimate(body).change).toBe(2);
    // 全是只追加文件时 change 为 0、不走兜底
    // All append-only files: change is 0 without the fallback
    const onlyIndex = ticket('- **Change**: `CHANGELOG.md`：加一条。', '- [x] 第一条\n');
    expect(ticketEstimate(onlyIndex, appendOnly)).toEqual({ change: 0, criteria: 1, kind: 'code', checks: 0, fallback: false });
  });

  it('验收标准只数复选框条目：已勾选的 `- [x]` 也算，没有这一节时为 0', () => {
    expect(ticketEstimate(ticket(changeLine, '- [x] 第一条\n- [X] 第二条\n')).criteria).toBe(2);
    expect(ticketEstimate('## What to build\n\n做什么。\n\n## Implementation guide\n\n' + changeLine).criteria).toBe(0);
  });

  it('标记格式不对（非数字、负数、小数、空值）时 lines 为 undefined', () => {
    for (const bad of ['<!-- sandcastle:size lines=abc -->', '<!-- sandcastle:size lines=-5 -->', '<!-- sandcastle:size lines=12.5 -->', '<!-- sandcastle:size lines= -->']) {
      expect(ticketEstimate(ticket(changeLine + '\n' + bad)).lines, bad).toBeUndefined();
    }
  });

  it('议题类型 kind：kind=verify 读出 verify、lines 照读，kind=xyz、kind 缺省和格式不对都按 code', () => {
    const est = (marker: string) => ticketEstimate(ticket([changeLine, marker].join('\n')));
    expect(est('<!-- sandcastle:size lines=30 kind=verify -->')).toEqual({ change: 1, criteria: 2, lines: 30, kind: 'verify', checks: 0, fallback: false });
    // kind= 后面直接接 -->：非贪婪匹配，值不带进箭头
    // `kind=` directly followed by `-->`: non-greedy match, the arrow doesn't leak into the value
    expect(est('<!-- sandcastle:size lines=0 kind=verify-->').kind).toBe('verify');
    expect(est('<!-- sandcastle:size lines=10 kind=xyz -->').kind).toBe('code');
    // 只有老标记（没有 kind）时按 code
    // Old marker without kind: code
    expect(est('<!-- sandcastle:size lines=150 -->').kind).toBe('code');
    expect(est('<!-- sandcastle:size lines=abc -->').kind).toBe('code');
    expect(ticketEstimate(ticket(changeLine)).kind).toBe('code');
  });

  it('验证量 checks：Browser check 子条目数加 E2E 子条目数，只数 Implementation guide 一节', () => {
    const body = ticket([
      '- **Change**: `app/.server/a.ts:1`：改。',
      '- **Browser check**（管理员打开 /items）：',
      '  - 打开 /items，应该看到 10 行',
      '  - 点「新建」，应该弹出表单',
      '  - 提交空表单，应该报必填错',
      '- **E2E**（每个场景一条）：',
      '  - e2e/items.spec.ts:10：列表分页',
      '  - e2e/items.spec.ts:40：新建校验',
      '<!-- sandcastle:size lines=120 -->',
    ].join('\n'));
    expect(ticketEstimate(body).checks).toBe(5);
  });

  it('Browser check / E2E 列表项存在但步骤全写在同一行：各算 1', () => {
    const body = ticket([
      changeLine,
      '- **Browser check**：管理员打开 /items，应该看到列表。',
      '- **E2E**：跑通 e2e/items.spec.ts 冒烟。',
    ].join('\n'));
    expect(ticketEstimate(body).checks).toBe(2);
  });

  it('What to build 等其他节里的 Browser check / E2E 不算，都没有时 checks 为 0', () => {
    const body = [
      '## What to build',
      '',
      '- **Browser check**：打开 /home。',
      '- **E2E**：',
      '  - e2e/home.spec.ts:1：冒烟',
      '',
      '## Acceptance criteria',
      '',
      '- [ ] 第一条',
      '',
      '## Implementation guide',
      '',
      changeLine,
    ].join('\n');
    expect(ticketEstimate(body).checks).toBe(0);
  });

  it('只数顶层 **label** 列表项：嵌在别的列表项下面的 **E2E** 子条目不算', () => {
    const body = ticket([
      changeLine,
      '- **Watch out**：',
      '  - **E2E** 场景别改',
      '    - e2e/items.spec.ts:10 保持原样',
    ].join('\n'));
    expect(ticketEstimate(body).checks).toBe(0);
  });

  it('以验证为主的议题：lines=0、change=0 时 checks 也大于 0，kind 是 verify', () => {
    const body = ticket([
      '- **Browser check**：',
      '  - 打开 /items，应该看到 10 行',
      '  - 筛选后应该只剩 3 行',
      '<!-- sandcastle:size lines=0 kind=verify -->',
    ].join('\n'), '- [ ] 打开页面看到 10 行\n');
    const est = ticketEstimate(body);
    expect(est.lines).toBe(0);
    expect(est.change).toBe(0);
    expect(est.checks).toBeGreaterThan(0);
    expect(est.kind).toBe('verify');
  });

  it('兜底分支不把 E2E 子条目的路径算进 change', () => {
    const body = ticket([
      '- 照 `vitest.config.ts:55` 调超时。',
      '- **E2E**（新增场景）：',
      '  - `e2e/items.spec.ts:10`：列表分页',
    ].join('\n'));
    expect(ticketEstimate(body)).toEqual({ change: 1, criteria: 2, kind: 'code', checks: 1, fallback: true });
  });
});

describe('Sandcastle 的 blocker 与子议题 blockersOf / splitChildren', () => {
  it('Blocked by：括号里的议题号是说明不算，括号外一行几个都算', () => {
    const body = [
      '## What to build', '', '见 #1。', '',
      '## Blocked by', '',
      '- #487（原为 #472，已拆议题）',
      '- #548 (原为 #489，已拆议题)',
      '- #275、#276（#267 已拆分）',
      '- #305, #306',
      '- 无（#280 已关闭）',
      '- #548',
      '', '## Implementation guide', '', '- 等 #999 合并后再做。',
    ].join('\n');
    expect(blockersOf(body)).toEqual([487, 548, 275, 276, 305, 306]);
  });

  it('Blocked by：只认列表项里的议题号，列表后的说明段落、续行、单独一行的议题号不算', () => {
    const body = [
      '## Blocked by', '',
      '- #90（…）',
      '* #91',
      '- [ ] #92',
      '1. #93',
      '  续行提到 #94',
      '',
      '属于 #77（自举）。',
      '#78',
    ].join('\n');
    expect(blockersOf(body)).toEqual([90, 91, 92, 93]);
  });

  it('Blocked by：没有这一节时为空', () => {
    expect(blockersOf('## What to build\n\n依赖 #12。\n')).toEqual([]);
  });

  it('Split into：只认列表项开头的议题号，同一行后面的议题、不以议题号开头的列表项和说明段落都不算', () => {
    const body = [
      '## Split into', '',
      '- [ ] #496 ①a：新建 publishing.ts（blocked by #495）',
      '- [x] #497 ①b：合并组接入，已拆成 #510、#511',
      '- #68 推断登记（blocked by #67）',
      '- 删除 `publish-rules.ts` 挪到 #500，排在 #468 之后。',
      '',
      '上面的检查点改为在 #496、#497 都合并后执行。#465–#468 改为被 #497 block。',
    ].join('\n');
    expect(splitChildren(body)).toEqual([496, 497, 68]);
  });

  it('parentOf：认同一行和下一行两种写法，只取第一个议题号，没有 ## Parent 时返回 undefined', () => {
    // 下一行的写法（prep 模板的默认格式）
    expect(parentOf('## What to build\n\n做。\n\n## Parent\n\n#196\n\n## Blocked by\n\n- #1\n')).toBe(196);
    // 同一行的写法；一节里出现多个议题号时只取第一个
    expect(parentOf('## Parent #196\n\n原为 #12 的拆议题。\n')).toBe(196);
    // 到下一个 ## 为止，后面一节里的议题号不算
    expect(parentOf('## Parent\n\n#196\n\n## Blocked by\n\n- #12\n')).toBe(196);
    expect(parentOf('## What to build\n\n没有父议题，提到 #196 也不算。\n')).toBeUndefined();
    expect(parentOf('## Parent\n\n（没有写议题号）\n')).toBeUndefined();
  });

  it('childrenToEndorse：open、作者是 agent 身份、## Parent 指回父议题、列在 Split into 里的子议题返回', () => {
    const parentBody = ['## Split into', '', '- [ ] #301 ①：新建模块', '- [ ] #302 ②：接入'].join('\n');
    const child = (number: number, body: string, login: string) => ({ number, body, author: { login, bot: true } });
    expect(childrenToEndorse(300, parentBody, [
      child(301, '## Parent\n\n#300\n', 'app/sandcastle-agent'),
      child(302, '## Parent #300\n', 'sandcastle-agent'),
    ], 'sandcastle-agent')).toEqual([301, 302]);
  });

  it('childrenToEndorse：## Parent 指向别的议题、作者不是 agent、不在 Split into 里的都不返回', () => {
    const parentBody = ['## Split into', '', '- [ ] #301 ①：新建模块'].join('\n');
    const child = (number: number, body: string, login = 'app/sandcastle-agent') => ({ number, body, author: { login, bot: true } });
    expect(childrenToEndorse(300, parentBody, [
      child(301, '## Parent\n\n#400\n'), // 指向别的父议题
      child(302, '## Parent\n\n#300\n', 'someone-else'), // 作者不是 agent 身份
      child(303, '## Parent\n\n#300\n'), // 不在父议题的 Split into 里
    ], 'sandcastle-agent')).toEqual([]);
  });

  it('childrenToEndorse：agent 登录名 X / X[bot] / app/X 三种写法都命中', () => {
    const parentBody = ['## Split into', '', '- [ ] #311', '- [ ] #312', '- [ ] #313'].join('\n');
    const child = (number: number, login: string) => ({ number, body: '## Parent\n\n#300\n', author: { login, bot: true } });
    expect(childrenToEndorse(300, parentBody, [child(311, 'sandcastle-agent'), child(312, 'sandcastle-agent[bot]'), child(313, 'app/sandcastle-agent')], 'sandcastle-agent')).toEqual([311, 312, 313]);
  });

  it('childrenToEndorse：agentLogin 没配时返回空列表（子议题作者就是宿主机，本来就可信）', () => {
    const parentBody = ['## Split into', '', '- [ ] #301'].join('\n');
    const children = [{ number: 301, body: '## Parent\n\n#300\n', author: { login: 'someone', bot: false } }];
    expect(childrenToEndorse(300, parentBody, children, undefined)).toEqual([]);
  });

  it('childrenToEndorse：孙议题的 Parent 段先写祖父议题号（#494（由 #500 拆出））也选中，只写别的议题号照旧不选（#548）', () => {
    const parentBody = ['## Split into', '', '- [ ] #301 ①：新建模块', '- [ ] #302 ②：接入'].join('\n');
    const child = (number: number, body: string) => ({ number, body, author: { login: 'app/sandcastle-agent', bot: true } });
    expect(childrenToEndorse(300, parentBody, [
      // prep 给孙议题写的格式：第一个是祖父、第二个才是拆出它的父议题
      child(301, '## Parent\n\n#200（由 #300 拆出）\n'),
      // Parent 段里没有任何一个议题号等于父议题：照旧不选
      child(302, '## Parent\n\n#400\n'),
    ], 'sandcastle-agent')).toEqual([301]);
  });

  it('parentMentions：取 Parent 段里所有议题号（含标题行写法、全角括号），去重，没有这一节返回空（#548）', () => {
    // 下一行的写法，段内多个议题号都收、去重
    expect(parentMentions('## What to build\n\n做。\n\n## Parent\n\n#494（由 #500 拆出）\n\n## Blocked by\n\n- #1\n')).toEqual([494, 500]);
    // 同一行的写法也不丢标题行上的议题号
    expect(parentMentions('## Parent #494\n\n原为 #494 的拆议题，由 #500 拆出。\n')).toEqual([494, 500]);
    // 到下一个 ## 为止，后面一节里的议题号不算
    expect(parentMentions('## Parent\n\n#500\n\n## Blocked by\n\n- #494\n')).toEqual([500]);
    expect(parentMentions('## What to build\n\n没有父议题，提到 #500 也不算。\n')).toEqual([]);
    expect(parentMentions('## Parent\n\n（没有写议题号）\n')).toEqual([]);
  });

  it('childrenParentMismatch：只返回列在 Split into、作者是 agent、Parent 段不含父议题号的子议题（#548 告警目标）', () => {
    const parentBody = ['## Split into', '', '- [ ] #301 ①：新建模块', '- [ ] #302 ②：接入', '- [ ] #304 ③：收尾'].join('\n');
    const child = (number: number, body: string, login = 'app/sandcastle-agent') => ({ number, body, author: { login, bot: true } });
    expect(childrenParentMismatch(300, parentBody, [
      child(301, '## Parent\n\n#400\n'), // 列在 Split into 里但 Parent 指向别的议题：要告警
      child(302, '## Parent\n\n#400\n', 'someone-else'), // 作者不是 agent 身份：不告警
      child(303, '## Parent\n\n#400\n'), // 不在 Split into 里：不告警
      child(304, '## Parent\n\n#494（由 #300 拆出）\n'), // Parent 段里有父议题号：会被背书，不告警
    ], 'sandcastle-agent')).toEqual([301]);
    // agentLogin 没配时本来就不用背书，没有可告警的
    expect(childrenParentMismatch(300, parentBody, [child(301, '## Parent\n\n#400\n')], undefined)).toEqual([]);
  });
});

describe('prep 拆出的新子议题 newlySplit', () => {
  const issue = (number: number, labels: string[]) => ({ number, labels });

  it('新出现、不带 held 标签的议题返回（可信子议题仍触发立即再调度）', () => {
    expect(newlySplit([issue(330, ['Sandcastle']), issue(331, ['Sandcastle'])], new Set(), ['needs-triage'])).toEqual([330, 331]);
  });

  it('带 needs-triage 的议题不返回（等维护者确认，不算新拆出的子议题，否则调度每轮空转重排）', () => {
    expect(newlySplit([issue(328, ['Sandcastle', 'needs-triage'])], new Set(), ['needs-triage'])).toEqual([]);
  });

  it('在 prepped 里的议题不返回（这轮已经进过 prep 列表，不是新议题）', () => {
    expect(newlySplit([issue(329, ['Sandcastle'])], new Set([329]), ['needs-triage'])).toEqual([]);
  });

  it('混合时只返回新出现又没被挡的议题，保持输入顺序', () => {
    const issues = [issue(328, ['Sandcastle', 'needs-triage']), issue(329, ['Sandcastle']), issue(330, ['Sandcastle', 'sandcastle:stuck'])];
    expect(newlySplit(issues, new Set([329]), ['needs-triage', 'sandcastle:stuck'])).toEqual([]);
    expect(newlySplit(issues, new Set(), ['needs-triage', 'sandcastle:stuck'])).toEqual([329]);
  });
});

describe('prep 卡住时要人拍板的问题原文 prepStuckQuestion（#671）', () => {
  const c = (login: string, body: string): ForgeComment => ({ body, author: { login, bot: false } });
  // main.ts 传的是宿主机登录名加 agentLogins（agent 身份带 / 不带 [bot] 后缀两种写法都认）。 / main.ts passes the host login plus agentLogins (the agent identity counts with and without the [bot] suffix).
  const logins = ['kobe4cn', 'sandcastle-agent-kobe4cn', 'sandcastle-agent-kobe4cn[bot]'];

  it('快照之后 agent 身份新留的评论 → 取其中最后一条正文，trim 后返回（xxx[bot] 写法也认）', () => {
    const before = [c('someone', '快照前的旧评论')];
    const after = [
      ...before,
      c('sandcastle-agent-kobe4cn', '第一条要拍板的问题\n'),
      c('someone-else', '别人的评论'),
      c('sandcastle-agent-kobe4cn[bot]', '  第二条要拍板的问题  '),
    ];
    expect(prepStuckQuestion(before, after, logins)).toBe('第二条要拍板的问题');
  });

  it('宿主机身份新留的评论也认（登录名不分大小写）', () => {
    expect(prepStuckQuestion([], [c('Kobe4CN', '宿主机要拍板的问题')], logins)).toBe('宿主机要拍板的问题');
  });

  it('没有新评论 / 新评论作者不匹配 / 快照为 undefined → undefined；trim 后为空也算没找到', () => {
    const before = [c('someone', '快照前的旧评论')];
    expect(prepStuckQuestion(before, before, logins)).toBeUndefined();
    expect(prepStuckQuestion(before, [...before, c('someone-else', '别的评论')], logins)).toBeUndefined();
    expect(prepStuckQuestion(undefined, [c('sandcastle-agent-kobe4cn', '要拍板的问题')], logins)).toBeUndefined();
    expect(prepStuckQuestion([], [c('sandcastle-agent-kobe4cn', '   ')], logins)).toBeUndefined();
  });

  it('带 needs-human 标记的评论比最后一条早，仍取带标记的那条，返回值不含标记（#672）', () => {
    const before = [c('someone', '快照前的旧评论')];
    const after = [
      ...before,
      c('sandcastle-agent-kobe4cn', `${NEEDS_HUMAN_MARK}\n要不要放宽合并门槛？推荐：不放宽\n`),
      c('sandcastle-agent-kobe4cn', '<!-- sandcastle:decided -->\n已代拍板，不是要人拍板的问题'),
    ];
    expect(prepStuckQuestion(before, after, logins)).toBe('要不要放宽合并门槛？推荐：不放宽');
    // 标记出现在正文中间的不算（只认以标记开头）。 / A marker in the middle of a body doesn't count (only a leading one does).
    expect(prepStuckQuestion([], [c('sandcastle-agent-kobe4cn', `中间出现 ${NEEDS_HUMAN_MARK} 不算标记`)], logins)).toBe(`中间出现 ${NEEDS_HUMAN_MARK} 不算标记`);
  });

  it('别的登录名写的带标记评论不认，退回最后一条（#672）', () => {
    expect(
      prepStuckQuestion([], [c('someone-else', `${NEEDS_HUMAN_MARK}\n别人冒写的标记`), c('kobe4cn', '宿主机的普通评论')], logins),
    ).toBe('宿主机的普通评论');
  });

  it('只有标记没有正文算没命中：退回最后一条；最后一条就只剩标记时返回 undefined、标记不进返回值（#672）', () => {
    const marked = `  ${NEEDS_HUMAN_MARK}  `;
    expect(prepStuckQuestion([], [c('sandcastle-agent-kobe4cn', marked), c('sandcastle-agent-kobe4cn', '不带标记的最后一条')], logins)).toBe('不带标记的最后一条');
    expect(prepStuckQuestion([], [c('sandcastle-agent-kobe4cn', marked)], logins)).toBeUndefined();
  });
});

describe('SANDCASTLE_ONLY 拆出子议题的范围展开 expandOnly', () => {
  // 一个议题的正文只写 ## Split into 清单，其余部分无关。
  // A ticket body holding only the ## Split into list; the rest doesn't matter here.
  const split = (children: number[]) => `## What to build\n\n做。\n\n## Split into\n\n${children.map((n) => `- [ ] #${n} 子议题`).join('\n')}`;

  it('一层展开：被选议题 Split into 清单里的子议题都算进范围', () => {
    const bodies = new Map([[1, split([11, 12, 13])]]);
    expect(expandOnly([1], (n) => bodies.get(n))).toEqual({ descendants: new Map([[1, [11, 12, 13]]]), split: new Set([1]) });
  });

  it('递归展开：子议题再拆出的孙议题也算，按 BFS 顺序', () => {
    const bodies = new Map([
      [1, split([11, 12])],
      [11, split([111, 112])],
      [112, split([1121])],
    ]);
    expect(expandOnly([1], (n) => bodies.get(n))).toEqual({ descendants: new Map([[1, [11, 12, 111, 112, 1121]]]), split: new Set([1, 11, 112]) });
  });

  it('环：清单指回自己或互相指时不死循环，每个议题只收一次', () => {
    const bodies = new Map([
      [1, split([11, 12])],
      [11, split([1])],
      [12, split([12])],
    ]);
    expect(expandOnly([1], (n) => bodies.get(n)).descendants).toEqual(new Map([[1, [11, 12]]]));
  });

  it('bodyOf 返回 undefined 时这个议题不展开（fail-closed：不扩大范围），也不再取它的子议题', () => {
    const bodies = new Map([[1, split([11])]]);
    const seen: number[] = [];
    const out = expandOnly([1], (n) => { seen.push(n); return bodies.get(n); });
    expect(out).toEqual({ descendants: new Map([[1, [11]]]), split: new Set([1]) });
    expect(seen).toEqual([1, 11]);
  });

  it('只有 ## Parent 指向被选议题、没被列进清单的议题不纳入（谁都能写 Parent，不算数）', () => {
    const bodies = new Map([
      [1, split([11])],
      [99, '## What to build\n\n做。\n\n## Parent\n\n#1\n'],
    ]);
    expect(expandOnly([1], (n) => bodies.get(n))).toEqual({ descendants: new Map([[1, [11]]]), split: new Set([1]) });
  });

  it('深度上限 3：第 3 层的后代收进范围但不再往下展开', () => {
    const bodies = new Map([
      [1, split([11])],
      [11, split([111])],
      [111, split([1111])],
      [1111, split([11111])],
    ]);
    const out = expandOnly([1], (n) => bodies.get(n));
    expect(out.descendants.get(1)).toEqual([11, 111, 1111]);
    // 到了深度上限、没往下展开的 1111 不算已拆分（留在退出判定里）。
    // 1111, at the depth cap and never expanded, doesn't count as split (it stays in the exit decision).
    expect(out.split).toEqual(new Set([1, 11, 111]));
  });

  it('总数上限 100：全展开最多收 100 个，多个被选议题共用这个上限', () => {
    // 每个议题列 10 个子议题：1 层 10 个、2 层 100 个，收到 100 个为止（BFS 先收前 9 个子议题的全部孙议题）。
    // Every ticket lists 10 children: 10 at depth 1 and 100 at depth 2; collecting stops at 100 (BFS takes all grandchildren of the first 9 children).
    const bodies = new Map<number, string>();
    for (let n = 1; n <= 2000; n++) bodies.set(n, split([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => n * 10 + i)));
    const out = expandOnly([1], (n) => bodies.get(n));
    expect(out.descendants.get(1)).toHaveLength(100);
    expect(out.descendants.get(1)!.slice(0, 10)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    // 两个被选议题也共用上限：第二个从第 101 个起收不到。
    // Two roots share the cap: the second gets nothing once 100 are collected.
    expect(expandOnly([1, 2], (n) => bodies.get(n)).descendants.get(2)).toEqual([]);
    // 子议题被上限截掉的议题不算已拆分（fail-closed：它留在退出判定里）：第 10 个子议题 19 的孙议题没收全。
    // A ticket whose children were cut by the cap doesn't count as split (fail-closed: it stays in the exit decision): child 19's grandchildren weren't all collected.
    expect(out.split.has(19)).toBe(false);
    expect(out.split.has(18)).toBe(true);
  });
});

describe('SANDCASTLE_ONLY 退出判定要遍历的议题 onlyTargets', () => {
  it('已拆分的被选议题换成它的全部后代，未拆分的保持原样，按议题号升序', () => {
    expect(onlyTargets([1, 2], { descendants: new Map([[1, [11, 12]], [2, []]]), split: new Set([1]) })).toEqual([2, 11, 12]);
  });

  it('同一个议题被多个被选议题列到时去重', () => {
    expect(onlyTargets([5, 9], { descendants: new Map([[5, [30, 20]], [9, [20]]]), split: new Set([5, 9]) })).toEqual([20, 30]);
  });

  it('展开结果里缺了这个被选议题（还没展开过）时保持原样', () => {
    expect(onlyTargets([7], { descendants: new Map(), split: new Set() })).toEqual([7]);
  });
  it('两层拆分：自己也拆过的中间层子议题换成它的后代，只遍历没再拆分的议题', () => {
    const split = (children: number[]) => `## Split into\n\n${children.map((n) => `- [ ] #${n} 子议题`).join('\n')}`;
    const bodies = new Map([
      [1, split([11, 12])],
      [11, split([111, 112])],
    ]);
    expect(onlyTargets([1], expandOnly([1], (n) => bodies.get(n)))).toEqual([12, 111, 112]);
  });

  it('正文取不到的后代不算已拆分，留在遍历里（fail-closed：按 waiting 算、不退出）', () => {
    const split = (children: number[]) => `## Split into\n\n${children.map((n) => `- [ ] #${n} 子议题`).join('\n')}`;
    // 11 的正文取不到（bodies 里没有）。 / 11's body is unavailable (missing from bodies).
    const bodies = new Map([
      [1, split([11, 12])],
      [12, split([121])],
    ]);
    expect(onlyTargets([1], expandOnly([1], (n) => bodies.get(n)))).toEqual([11, 121]);
  });
});

describe('Sandcastle 空转退出的原因 idleSummary', () => {
  const labels = { picked: 'Sandcastle', stuck: 'sandcastle:stuck' };
  const original = termLanguage();
  afterEach(() => setTermLanguage(original, {}));

  it('中文：按议题号升序逐行写出被哪些 blocker 挡住', () => {
    setTermLanguage('zh', {});
    expect(idleSummary(new Map([[12, [3, 5]], [7, [2]]]), labels)).toBe(
      ['一个议题都没开工就结束了，原因：', '  #7 等 #2', '  #12 等 #3、#5'].join('\n'),
    );
  });

  it('英文：没有被挡的议题时给通用原因，含两个标签名', () => {
    setTermLanguage('en', {});
    const s = idleSummary(new Map(), labels);
    expect(s.split('\n')).toHaveLength(1);
    expect(s).toContain('Sandcastle');
    expect(s).toContain('sandcastle:stuck');
    expect(s).toMatch(/^No ticket/);
  });

  it('英文：被挡的议题用 waiting on 列出', () => {
    setTermLanguage('en', {});
    expect(idleSummary(new Map([[12, [3, 5]], [7, [2]]]), labels)).toBe(
      ['Stopped without starting any ticket:', '  #7 waiting on #2', '  #12 waiting on #3, #5'].join('\n'),
    );
  });

  it('中文：没有被挡的议题时给通用原因，含两个标签名', () => {
    setTermLanguage('zh', {});
    const s = idleSummary(new Map(), labels);
    expect(s.split('\n')).toHaveLength(1);
    expect(s).toContain('没有可以开工的议题');
    expect(s).toContain('Sandcastle');
    expect(s).toContain('sandcastle:stuck');
  });
});

describe('Sandcastle prep 出错被跳过时的结尾说明 prepErrorSummary', () => {
  const original = termLanguage();
  afterEach(() => setTermLanguage(original, {}));

  it('中文：按议题号升序列出被跳过的议题，不说「全部完成」，写明下次运行会重试', () => {
    setTermLanguage('zh', {});
    expect(prepErrorSummary([193, 189, 190])).toBe(
      '这次运行有 3 个范围内的议题 prep 出错被跳过：#189、#190、#193，详情见错误日志；下次运行会重试',
    );
  });

  it('英文：按议题号升序列出被跳过的议题，不出现 All done', () => {
    setTermLanguage('en', {});
    const s = prepErrorSummary([191, 189]);
    expect(s).toBe('2 in-scope tickets were skipped by prep errors this run: #189, #191; details are in the error log, and the next run will retry them');
    expect(s).not.toContain('All done');
  });

  it('单个议题的英文用单数', () => {
    setTermLanguage('en', {});
    expect(prepErrorSummary([189])).toContain('1 in-scope ticket ');
  });
});

// #545 正文「第一次的失败」一节的原样摘要：两个文件、两种根因（源库连接超时 / TypeError）。
const flakySummary = [
  '重跑通过。第一次的失败：',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' FAIL  test/http/mcp.test.ts > /mcp 工具 > 无权限或输入不对的工具调用是 isError 结果（403 的说明原样给出），不是 500',
  'Error: 无法连接数据源：IO Error: Unable to connect to Postgres at "connect_timeout=10": connection to server at "host.containers.internal" (192.168.127.254), port 5432 failed: timeout expired',
  '',
  ' ❯ app/.server/sources.ts:66:11',
  '     64| async function probe(spec: SourceSpec) {',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯',
  '',
  ' FAIL  test/http/sources.test.ts > 同步范围 > 登记后列出表与估算行数',
  'TypeError: Cannot read properties of null (reading \'match\')',
  ' ❯ sourceIdOf test/http/sources.test.ts:40:66',
  '',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯',
  '',
  '',
  ' Test Files  2 failed | 145 passed (147)',
  '      Tests  2 failed | 1541 passed | 2 expected fail (1545)',
].join('\n');

describe('Sandcastle 偶发失败的报错签名 flakyFailures / flakySignature', () => {
  it('每个 FAIL 行后面第一条非空行是报错：连接超时和 TypeError 各得一个签名，统计行不算', () => {
    expect(flakyFailures(flakySummary)).toEqual([
      {
        file: 'test/http/mcp.test.ts',
        signature:
          'Error: 无法连接数据源：IO Error: Unable to connect to Postgres at "connect_timeout=N": connection to server at "<host>" (<ip>), port N failed: timeout expired',
      },
      { file: 'test/http/sources.test.ts', signature: "TypeError: Cannot read properties of null (reading 'match')" },
    ]);
  });

  it('只有 IP、端口、行号不同的报错得到同一个签名；超长报错截到 160 字', () => {
    const first = flakySignature('Error: 连接超时 at "host.containers.internal" (192.168.127.254), port 5432 ❯ app/.server/sources.ts:66:11');
    expect(first).toBe('Error: 连接超时 at "<host>" (<ip>), port N ❯ app/.server/sources.ts:N:N');
    expect(
      flakySignature('Error: 连接超时 at "host.containers.internal" (192.168.100.1), port 5555 ❯ app/.server/sources.ts:99:1'),
    ).toBe(first);
    expect(flakySignature(`${'x'.repeat(200)} 12.34.56.78 12345678-1234-1234-1234-123456789012`)).toBe(
      'x'.repeat(200).slice(0, 160),
    );
  });

  it('同一个文件多条 FAIL 只取第一条报错；UUID 换占位；摘要被截断只剩 FAIL 行时签名为空串', () => {
    const twice = [
      ' FAIL  test/a.test.ts > 用例一',
      'AssertionError: expected 1 to be 2',
      ' FAIL  test/a.test.ts > 用例二',
      'Error: 第二条的报错不该取到',
      '',
      ' FAIL  test/trunc.test.ts > 只有 FAIL 行，摘要被 head 截断',
      '',
      ' Test Files  2 failed | 145 passed (147)',
    ].join('\n');
    expect(flakyFailures(twice)).toEqual([
      { file: 'test/a.test.ts', signature: 'AssertionError: expected N to be N' },
      { file: 'test/trunc.test.ts', signature: '' },
    ]);
    expect(flakySignature('upsert 冲突：7c9e6679-7425-40de-944b-e07fc1f90ae7 已存在')).toBe(
      'upsert 冲突：<uuid> 已存在',
    );
  });
});

describe('Sandcastle 门槛输出里重跑才过的文件 rerunPassedFiles（#658）', () => {
  it('只取 GATE_FLAKY 之前列出的文件行：每个分段前都算、整行匹配项目正则、去重', () => {
    const out = ['单元测试失败：', 'test/a.test.ts', 'test/a.test.ts', '别的行.txt', 'GATE_FLAKY', '重跑通过', '后置段失败：', 'test/b.test.ts', 'GATE_FLAKY', '重跑也通过'].join('\n');
    expect(rerunPassedFiles(out)).toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });

  it('没有 GATE_FLAKY（没重跑）或 GATE_FLAKY 前没有文件行时是空清单', () => {
    expect(rerunPassedFiles('test/a.test.ts\n一切通过')).toEqual([]);
    expect(rerunPassedFiles('GATE_FLAKY\n重跑通过')).toEqual([]);
  });

  it('伪造的 GATE_FLAKY 行拿不出文件就不给清单：输出是不可信的 PR 代码，只按项目正则认（#720 验收意见 2）', () => {
    expect(rerunPassedFiles('GATE_FLAKY GATE_FLAKY GATE_FLAKY\n任意内容')).toEqual([]);
    expect(rerunPassedFiles('随便写 GATE_FLAKY\n../../etc/passwd')).toEqual([]);
  });

  it('自定义 testFile 正则照它整行匹配', () => {
    expect(rerunPassedFiles('suite/login_spec.rb\nGATE_FLAKY', /^suite\/\S+_spec\.rb$/)).toEqual(['suite/login_spec.rb']);
  });
});

describe('Sandcastle 偶发失败按签名分组新建议题 flakyTickets', () => {
  const timeout = 'Error: connect ETIMEDOUT 10.88.0.1:5432';
  const sig = flakySignature(timeout);
  const marker = `<!-- flaky-sig: ${sig} -->`;
  const summary = [' FAIL  test/a.test.ts > x', timeout, ' FAIL  test/b.test.ts > y', 'Error: connect ETIMEDOUT 10.88.0.2:6543'].join('\n');
  const ticket = (number: number, title: string, body = '') => ({ number, title, body });

  it('(a) 同签名的两个文件只出一组，标题带「等 2 个文件」，带签名标记', () => {
    expect(flakyTickets(['test/a.test.ts', 'test/b.test.ts'], summary, [])).toEqual([
      { files: ['test/a.test.ts', 'test/b.test.ts'], signature: sig, marker, title: '偶发失败：test/a.test.ts 等 2 个文件', existing: undefined },
    ]);
  });

  it('(b) 正文含签名标记的议题优先于标题能匹配上的议题', () => {
    const open = [ticket(10, '偶发失败：test/b.test.ts'), ticket(11, '偶发失败：test/z.test.ts', `正文\n${marker}`)];
    expect(flakyTickets(['test/a.test.ts', 'test/b.test.ts'], summary, open).map((t) => t.existing)).toEqual([11]);
  });

  it('(c) 没有标记时，老标题 `偶发失败：<文件>` 能匹配就用老议题', () => {
    const open = [ticket(12, '偶发失败：test/b.test.ts', '老议题没有标记')];
    expect(flakyTickets(['test/a.test.ts', 'test/b.test.ts'], summary, open)[0]!.existing).toBe(12);
  });

  it('(d) 签名为空（摘要截断）的文件各成一组、没有标记，只按标题匹配', () => {
    const cut = ' FAIL  test/a.test.ts > x\n FAIL  test/b.test.ts > y';
    const open = [ticket(13, '偶发失败：test/b.test.ts'), ticket(14, '别的', '<!-- flaky-sig:  -->')];
    expect(flakyTickets(['test/a.test.ts', 'test/b.test.ts'], cut, open)).toEqual([
      { files: ['test/a.test.ts'], signature: '', marker: undefined, title: '偶发失败：test/a.test.ts', existing: undefined },
      { files: ['test/b.test.ts'], signature: '', marker: undefined, title: '偶发失败：test/b.test.ts', existing: 13 },
    ]);
  });

  it('(e) 签名里的 `-->` 在标记里换成 `--›`，正文含该标记的议题能认出来', () => {
    const arrow = ' FAIL  test/a.test.ts > x\nError: expected --> got';
    const [t] = flakyTickets(['test/a.test.ts'], arrow, [ticket(15, '无关', '<!-- flaky-sig: Error: expected --› got -->')]);
    expect(t!.signature).toBe('Error: expected --> got');
    expect(t!.marker).toBe('<!-- flaky-sig: Error: expected --› got -->');
    expect(t!.existing).toBe(15);
  });
});

describe('Sandcastle 偶发失败开不新建议题 flakyTriage / flakyEnvironmental', () => {
  const now = new Date('2026-11-24T08:00:00Z');
  const timeout = { files: ['test/a.test.ts'], signature: 'Error: Test timed out in Nms.', existing: undefined };
  const assertion = { files: ['test/b.test.ts'], signature: 'AssertionError: expected N to be N', existing: undefined };
  const seen = (file: string, at: string) => ({ file, signature: 'x', at, issue: '1100' });

  it('(a) 超时、连不上、空签名算环境症状；断言失败不算', () => {
    for (const s of ['Error: Test timed out in Nms.', 'Error: Hook timed out in Nms.', 'Error: timeout exceeded when trying to connect', 'Error: connect ETIMEDOUT <ip>:N', 'Error: read ECONNRESET', '源库连接超时', ''])
      expect(flakyEnvironmental(s), s).toBe(true);
    expect(flakyEnvironmental('AssertionError: expected N to be N')).toBe(false);
  });

  it('(b) 超时类第一次出现只记录不新建议题；断言类马上新建议题；两种都记进历史', () => {
    const r = flakyTriage([timeout, assertion], [], '1200', now);
    expect(r.ticket).toEqual([assertion]);
    expect(r.deferred).toEqual([timeout]);
    expect(r.history.map((h) => [h.file, h.issue, h.at])).toEqual([
      ['test/a.test.ts', '1200', now.toISOString()],
      ['test/b.test.ts', '1200', now.toISOString()],
    ]);
  });

  it('(c) 同一文件 7 天内出现过就新建议题；超过 7 天的旧记录不算，并从历史里删掉', () => {
    expect(flakyTriage([timeout], [seen('test/a.test.ts', '2026-11-18T09:00:00Z')], '1200', now).ticket).toEqual([timeout]);
    const old = flakyTriage([timeout], [seen('test/a.test.ts', '2026-11-16T09:00:00Z'), seen('test/z.test.ts', '2026-11-23T00:00:00Z')], '1200', now);
    expect(old.deferred).toEqual([timeout]);
    expect(old.history.map((h) => h.file)).toEqual(['test/z.test.ts', 'test/a.test.ts']);
  });

  it('(d) 已有老议题的组照旧追加，不管是不是超时类', () => {
    const known = { ...timeout, existing: 1230 };
    expect(flakyTriage([known], [], '1200', now)).toMatchObject({ ticket: [known], deferred: [] });
  });
});

describe('prep 写坏正文的判定与恢复 prepBrokeBody / restoredBody（#883）', () => {
  // 一段常见形状的议题正文：What to build / Acceptance criteria / Blocked by，外加重复的「## 备注」看按次数比。
  // A typical ticket body: What to build / Acceptance criteria / Blocked by, plus a duplicated "## 备注" for count-based comparison.
  const snapshot = '## What to build\n\n做。\n\n## Acceptance criteria\n\n- [ ] 完成\n\n## Blocked by\n\n- #1\n\n## 备注\n\n一\n\n## 备注\n\n二\n';
  const prepGood = `${snapshot}\n## Implementation guide\n\n- **Change**: \`a.ts:1\`\n`;

  it('headings 列出 `## ` 二级标题（不算 ###，trim 掉两侧空白，去掉 \\r）', () => {
    expect(headings(snapshot)).toEqual(['What to build', 'Acceptance criteria', 'Blocked by', '备注', '备注']);
    expect(headings('### 不算\r\n##  标题  \r\n#### 四个也不算')).toEqual(['标题']);
    expect(headings('##What 没空格不算\n##ok')).toEqual([]);
  });

  it('判坏：正文为空或只有空白', () => {
    expect(prepBrokeBody(snapshot, '')).toBe(true);
    expect(prepBrokeBody(snapshot, '   \n\t  \r\n')).toBe(true);
  });

  it('判好：快照本来就是空的（空串或只有空白）——没有可恢复的内容，判坏会让空议题每轮重跑 prep', () => {
    expect(prepBrokeBody('', '')).toBe(false);
    expect(prepBrokeBody('   \n\t  \r\n', '')).toBe(false);
    // prep 在空议题上补写了正文也不算坏：快照是空的，「恢复」只会把 prep 写好的内容抹掉 / prep filling in an empty ticket isn't broken either: the snapshot is empty, "restoring" would wipe prep's work
    expect(prepBrokeBody('', '## What to build\n\n做。\n')).toBe(false);
  });

  it('判坏：快照里的标题在 prep 后丢了（## Acceptance criteria 整节没了）', () => {
    expect(prepBrokeBody(snapshot, '## What to build\n\n做。\n\n## Blocked by\n\n- #1\n')).toBe(true);
  });

  it('判坏：两个同名标题丢了一个也算（按次数比）', () => {
    expect(prepBrokeBody(snapshot, `${snapshot}## What to build 后追加\n`.replace('## 备注\n\n二\n', ''))).toBe(true);
    // 两个同名标题都还在则不坏 / both duplicated headings still present means intact
    expect(prepBrokeBody(snapshot, snapshot)).toBe(false);
  });

  it('判好：追加 Implementation guide、追加 Split into、只改标题下的正文、CRLF 与 LF 混用、标题末尾多空格、### 变化不影响', () => {
    expect(prepBrokeBody(snapshot, prepGood)).toBe(false);
    expect(prepBrokeBody(snapshot, `${prepGood}\n## Split into\n\n- #900 子议题\n`)).toBe(false);
    expect(prepBrokeBody(snapshot, snapshot.replace('做。', '做了，改了这一节。'))).toBe(false);
    expect(prepBrokeBody(snapshot.replaceAll('\n', '\r\n'), snapshot.replace('\n', '\r\n'))).toBe(false);
    expect(prepBrokeBody(snapshot, snapshot.replace('## What to build', '## What to build  '))).toBe(false);
    expect(prepBrokeBody(snapshot, `${snapshot}### 新增的三级标题\n\n内容\n`)).toBe(false);
    expect(prepBrokeBody(snapshot, snapshot.replace('###', '##').replace('- [ ] 完成', '- [x] 完成'))).toBe(false);
  });

  it('lostHeadings 列出丢掉的标题（含重复标题丢一个），没丢时为空', () => {
    expect(lostHeadings(snapshot, '## What to build\n\n做。\n\n## Blocked by\n\n- #1\n\n## 备注\n\n一\n')).toEqual(['Acceptance criteria', '备注']);
    expect(lostHeadings(snapshot, prepGood)).toEqual([]);
    expect(lostHeadings('', prepGood)).toEqual([]);
  });

  it('restoredBody：after 带快照没有的 Split into 时把这一节接到快照末尾；after 为空时等于快照', () => {
    const split = '\n## Split into\n\n- #900 子议题\n';
    expect(restoredBody(snapshot, `${snapshot}${split}`)).toBe(`${snapshot}\n\n## Split into\n\n- #900 子议题\n`);
    expect(restoredBody(snapshot, '')).toBe(snapshot);
    // 快照里本来就有 Split into：恢复成快照原样，不叠加 after 的版本 / the snapshot already has one: restore verbatim, no stacking
    const withSplit = `${snapshot}\n## Split into\n\n- #800 老子议题\n`;
    expect(restoredBody(withSplit, `${withSplit}${split}`)).toBe(withSplit);
  });
});

describe('Sandcastle 的父议题关闭判定 parentCloseVerdict', () => {
  const stateOf = (states: Record<number, 'open' | 'closed' | 'missing'>) => (n: number) => states[n] ?? 'missing';

  it('没有 ## Scenario 的旧父议题照旧可关（legacy），正文与评论里的待办不拖住', () => {
    const body = ['## What to build', '', '- [ ] 还没做的页面', '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    expect(parentCloseVerdict(body, ['- [ ] 评论里的待办'], stateOf({ 5: 'closed' }))).toEqual({ close: true, legacy: true });
  });

  it('## Scenario 写了「无用户场景」时没有待办就可关（legacy 为假）', () => {
    const body = ['## Scenario', '', '无用户场景。', '', '## Split into', '', '- [x] #5 重构'].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({}))).toEqual({ close: true, legacy: false });
  });

  it('「无用户场景」时只核对遗留待办：正文有一条未勾选待办就拖住，原因带原文行', () => {
    const body = ['## Scenario', '', '无用户场景。', '', '## What to build', '', '- [ ] 页面还没拆议题'].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({}))).toEqual({ close: false, reasons: [{ kind: 'todo', line: '- [ ] 页面还没拆议题' }] });
  });

  it('E2E 行指向的子议题还没关闭时拖住（open 不算关闭）', () => {
    const body = ['## Scenario', '', '- **E2E**: #5', '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({ 5: 'open' }))).toEqual({ close: false, reasons: [{ kind: 'e2eNotClosed', n: 5 }] });
  });

  it('E2E 子议题 missing（平台确认不存在）不算关闭，一样拖住', () => {
    const body = ['## Scenario', '', '- **E2E**: #5', '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({}))).toEqual({ close: false, reasons: [{ kind: 'e2eNotClosed', n: 5 }] });
  });

  it('E2E 子议题不在 ## Split into 清单里时拖住，即使它已关闭', () => {
    const body = ['## Scenario', '', '- **E2E**: #7', '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({ 7: 'closed' }))).toEqual({ close: false, reasons: [{ kind: 'e2eNotInSplit', n: 7 }] });
  });

  it('E2E 子议题已关闭且在 Split into、正文与评论都没有待办时可关', () => {
    const body = [
      '## Scenario', '', '角色：店员，入口：设置页。', '- **E2E**: #5', '',
      '## Acceptance criteria', '', '- [ ] 场景能走通', '',
      '## Split into', '', '- [x] #5 命令层', '- [x] #6 页面',
    ].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({ 5: 'closed', 6: 'closed' }))).toEqual({ close: true, legacy: false });
  });

  it('E2E 已关闭但正文里还有未接手的待办时拖住', () => {
    const body = [
      '## Scenario', '', '- **E2E**: #5', '',
      '## What to build', '', '- [ ] 邀请成员的页面还没拆议题', '',
      '## Split into', '', '- [x] #5 命令层',
    ].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({ 5: 'closed' }))).toEqual({
      close: false,
      reasons: [{ kind: 'todo', line: '- [ ] 邀请成员的页面还没拆议题' }],
    });
  });

  it('可信作者评论里的待办也拖住', () => {
    const body = ['## Scenario', '', '- **E2E**: #5', '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    expect(parentCloseVerdict(body, ['页面和路由目前还没有子议题：', '- [ ] 注册页面'], stateOf({ 5: 'closed' }))).toEqual({
      close: false,
      reasons: [{ kind: 'todo', line: '- [ ] 注册页面' }],
    });
  });

  it('不可信作者评论里的待办拖不住：isTrustedAuthor 过滤发生在调用方，没传进来的 - [ ] 评论不影响结果', () => {
    const body = ['## Scenario', '', '- **E2E**: #5', '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    // 调用方（main.ts）只把可信作者的评论正文传进来；这条用例模拟「唯一一条 - [ ] 评论来自不可信作者、被过滤掉」
    // / the caller (main.ts) passes only trusted authors' bodies; this simulates the only "- [ ]" comment coming from
    // an untrusted author and being filtered out
    expect(parentCloseVerdict(body, [], stateOf({ 5: 'closed' }))).toEqual({ close: true, legacy: false });
  });

  it('待办行带（→ #n）且 #n 已不是 open 的算已接手，全角半角括号都认，missing 也算接手', () => {
    const mk = (todo: string) =>
      ['## Scenario', '', '- **E2E**: #5', '', '## What to build', '', todo, '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    expect(parentCloseVerdict(mk('- [ ] 页面子议题（→ #6）'), [], stateOf({ 5: 'closed', 6: 'closed' }))).toEqual({ close: true, legacy: false });
    // #7 没写进状态表 → missing：议题已删除说明接手方已不存在，不再拖住 / #7 absent → missing: a deleted ticket no longer holds
    expect(parentCloseVerdict(mk('- [ ] 页面子议题 (→ #7)'), [], stateOf({ 5: 'closed' }))).toEqual({ close: true, legacy: false });
  });

  it('→ #n 指的议题还 open 时不算已接手，照样拖住', () => {
    const body = [
      '## Scenario', '', '- **E2E**: #5', '', '## What to build', '', '- [ ] 页面子议题（→ #6）', '',
      '## Split into', '', '- [x] #5 命令层',
    ].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({ 5: 'closed', 6: 'open' }))).toEqual({
      close: false,
      reasons: [{ kind: 'todo', line: '- [ ] 页面子议题（→ #6）' }],
    });
  });

  it('待办行里多个 → #n 全部不是 open 才算已接手（一个还在做就仍拖住）', () => {
    const mk = (todo: string) =>
      ['## Scenario', '', '- **E2E**: #5', '', '## What to build', '', todo, '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    expect(parentCloseVerdict(mk('- [ ] 命令与页面（→ #6）（→ #7）'), [], stateOf({ 5: 'closed', 6: 'closed', 7: 'open' }))).toEqual({
      close: false,
      reasons: [{ kind: 'todo', line: '- [ ] 命令与页面（→ #6）（→ #7）' }],
    });
    expect(parentCloseVerdict(mk('- [ ] 命令与页面（→ #6）（→ #7）'), [], stateOf({ 5: 'closed', 6: 'closed', 7: 'closed' }))).toEqual({ close: true, legacy: false });
  });

  it('## Split into 和 ## Acceptance criteria 两节里的 - [ ] 不算待办', () => {
    const body = [
      '## Scenario', '', '- **E2E**: #5', '',
      '## Acceptance criteria', '', '- [ ] 场景能走通', '',
      '## Split into', '', '- [ ] #5 命令层', '- [x] #6 页面',
    ].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({ 5: 'closed', 6: 'closed' }))).toEqual({ close: true, legacy: false });
  });

  it('超长待办行的原文截到 200 字，控制字符（CR / TAB）不误伤判定', () => {
    const long = '- [ ] ' + '超长'.repeat(300);
    const body = ['## Scenario', '', '- **E2E**: #5', '', '## What to build', '', long, '', '## Split into', '', '- [x] #5 命令层'].join('\n');
    const v = parentCloseVerdict(body, ['- [ ] 评论\t待办（→ #6）\r'], stateOf({ 5: 'closed', 6: 'closed' }));
    expect(v).toEqual({ close: false, reasons: [{ kind: 'todo', line: long.slice(0, 200) }] });
  });

  it('多个原因逐条返回：E2E 未关闭和遗留待办同时给出', () => {
    const body = [
      '## Scenario', '', '- **E2E**: #5', '', '## What to build', '', '- [ ] 页面还没拆议题', '',
      '## Split into', '', '- [x] #5 命令层',
    ].join('\n');
    expect(parentCloseVerdict(body, [], stateOf({ 5: 'open' }))).toEqual({
      close: false,
      reasons: [{ kind: 'e2eNotClosed', n: 5 }, { kind: 'todo', line: '- [ ] 页面还没拆议题' }],
    });
  });
});

describe('Sandcastle 的父议题拦下评论 parentHeld', () => {
  it('中文：列出各条原因，说明补齐后下一轮自动关闭或由人手动关闭', () => {
    const s = messages('zh').parentHeld([
      { kind: 'e2eNotClosed', n: 5 },
      { kind: 'todo', line: '- [ ] 注册页面还没拆议题' },
    ]);
    expect(s).toContain('#5');
    expect(s).toContain('还没关闭');
    expect(s).toContain('- [ ] 注册页面还没拆议题');
    expect(s).toContain('自动关闭');
    expect(s).toContain('手动关闭');
  });

  it('英文：parentHeld 列出原因并说明会自动关闭（英文文案单列一条）', () => {
    const s = messages('en').parentHeld([
      { kind: 'noE2E' },
      { kind: 'e2eNotInSplit', n: 7 },
      { kind: 'todo', line: '- [ ] invite-members page' },
    ]);
    expect(s).toContain('**E2E**');
    expect(s).toContain('#7');
    expect(s).toContain('- [ ] invite-members page');
    expect(s).toMatch(/automatically/i);
    expect(s).toMatch(/manually/i);
  });
});
