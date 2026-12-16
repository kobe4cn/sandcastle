// .claude/hooks/sandcastle-context.mjs：Sandcastle 沙箱里的上下文预算守卫（主模型看不到图时读图交给 screenshot-checker、到预算要求收尾交接）
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 钩子是 .mjs，没有类型声明
import { HARD, SOFT, TOTAL, budgetFrom, checkBigOutput, checkBudget, checkRead, checkStop, lastContext } from '../claude/hooks/sandcastle-context.mjs';

const HOOK = join(__dirname, '../claude/hooks/sandcastle-context.mjs');
const dir = mkdtempSync(join(tmpdir(), 'ctx-hook-'));

/** 写一份会话记录：每个数是一条 assistant 消息的上下文（全记在 cache_read 上），可混入合成消息。 */
function transcript(name: string, contexts: number[], extra: object[] = []) {
  const lines = contexts.map((n, i) =>
    JSON.stringify({ type: 'assistant', message: { id: `m${i}`, model: 'glm-5.3', usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: n } } }),
  );
  for (const e of extra) lines.push(JSON.stringify(e));
  const p = join(dir, `${name}.jsonl`);
  writeFileSync(p, `${lines.join('\n')}\n`);
  return p;
}

const env = { SANDCASTLE_PROFILE: 'glm', SANDCASTLE_PHASE: 'implement' };

// Stop 用例的会话记录形状（#846）：后台任务的启动 tool_use（run_in_background）、启动返回的 tool_result、完成通知、最后一条 assistant 文本
const bgUse = (id: string, name = 'Bash', input: object = { command: 'pnpm test > /tmp/t.log 2>&1', run_in_background: true }) => ({
  type: 'assistant',
  message: { id: `${id}-m`, model: 'glm-5.3', content: [{ type: 'tool_use', id, name, input }] },
});
const bgResult = (useId: string, text: string) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: [{ type: 'text', text }] }] },
});
const notification = (text: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const finalText = (text: string) => ({ type: 'assistant', message: { id: 'final-m', model: 'glm-5.3', content: [{ type: 'text', text }] } });
// 启动后台 Bash 的默认结果文本：bash_id 与输出文件都认得出来
const BG_RESULT = 'Command running in background (and not waiting): {"bash_id":"bash_1","output_file":"/tmp/t.log"}';
// 一份「启动了后台 Bash、拿到启动结果」的最小会话记录，extra 接在后面
const stopTranscript = (name: string, extra: object[] = []) => transcript(name, [10_000], [bgUse('toolu_bg'), bgResult('toolu_bg', BG_RESULT), ...extra]);

describe('checkRead：看不到图片的档案不读图片', () => {
  const read = (file_path: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path } });

  it('档案标了 SANDCASTLE_NO_IMAGES=1 时主线程读 png / jpg 被拦，提示交给 screenshot-checker', () => {
    const reason = checkRead(read('/w/.browser-check/01-a.png'), { ...env, SANDCASTLE_NO_IMAGES: '1' });
    expect(reason).toContain('看不到图片');
    expect(reason).toContain('screenshot-checker');
    expect(checkRead(read('/w/x.JPG'), { ...env, SANDCASTLE_NO_IMAGES: '1' })).toBeDefined();
  });

  it('非图片、档案没标、宿主机会话（没有 SANDCASTLE_PROFILE）都放行', () => {
    expect(checkRead(read('/w/app/x.ts'), { ...env, SANDCASTLE_NO_IMAGES: '1' })).toBeUndefined();
    expect(checkRead(read('/w/a.png'), env)).toBeUndefined();
    expect(checkRead(read('/w/a.png'), { SANDCASTLE_NO_IMAGES: '1' })).toBeUndefined();
  });

  it('screenshot-checker 子代理放行一张图，第二张拦下；别的子代理照样拦', () => {
    const noImg = { ...env, SANDCASTLE_NO_IMAGES: '1' };
    const state = new Map();
    const sub = (file: string, agent_type = 'screenshot-checker', agent_id = 'a1') => ({ ...read(file), agent_id, agent_type });
    expect(checkRead(sub('/w/1.png'), noImg, state)).toBeUndefined();
    expect(checkRead(sub('/w/1.png'), noImg, state)).toBeUndefined();
    expect(checkRead(sub('/w/2.png'), noImg, state)).toContain('只看一张图');
    expect(checkRead(sub('/w/2.png', 'screenshot-checker', 'a2'), noImg, state)).toBeUndefined();
    expect(checkRead(sub('/w/3.png', 'general-purpose', 'a3'), noImg, state)).toContain('看不到图片');
  });
});

describe('checkBudget：上下文到预算时要求收尾', () => {
  const post = (transcript_path: string, tool_response: unknown = 'ok', session_id = 's1') => ({ hook_event_name: 'PostToolUse', session_id, transcript_path, tool_response });

  it('lastContext 取最后一条非合成 assistant 消息的输入 + 缓存写 + 缓存读', () => {
    const p = transcript('last', [40_000, 90_000], [{ type: 'assistant', message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 0, cache_read_input_tokens: 0 } } }]);
    expect(lastContext(p)).toBe(90_000);
    expect(lastContext(join(dir, 'missing.jsonl'))).toBe(0);
  });

  it('不到 SOFT 不提醒；加上刚返回的大结果越过 SOFT 就提醒，implement 做完的照常输出 COMPLETE、没做完的按四节模板发交接评论', () => {
    const p = transcript('soft', [SOFT - 10_000]);
    expect(checkBudget(post(p), env, new Map())).toBeUndefined();
    const reason = checkBudget(post(p, 'x'.repeat(40_000)), env, new Map());
    expect(reason).toContain('git rev-parse HEAD');
    expect(reason).toContain('sandcastle:handoff');
    expect(reason).toContain('### 下一步');
    expect(reason).toContain('都已做完、相关测试通过，提交后照常输出 <promise>COMPLETE</promise>');
    expect(reason).toContain('这时不要输出 <promise>COMPLETE</promise>');
  });

  it('改文件的工具（Edit / Write 等）返回里的整份原文件不计入', () => {
    const p = transcript('edit', [SOFT - 10_000]);
    const big = { filePath: '/w/test/CATALOG.md', originalFile: 'x'.repeat(180_000) };
    expect(checkBudget({ ...post(p, big), tool_name: 'Edit' }, env, new Map())).toBeUndefined();
    expect(checkBudget({ ...post(p, big), tool_name: 'Bash' }, env, new Map())).toBeDefined();
  });

  it('同一会话每多 10k 才再提醒；越过 HARD 时一定提醒并要求立刻结束', () => {
    const state = new Map();
    expect(checkBudget(post(transcript('a', [SOFT + 1_000])), env, state)).toBeDefined();
    expect(checkBudget(post(transcript('b', [SOFT + 5_000])), env, state)).toBeUndefined();
    expect(checkBudget(post(transcript('c', [SOFT + 12_000])), env, state)).toBeDefined();
    expect(checkBudget(post(transcript('d', [HARD + 1_000])), env, state)).toContain('立刻');
    expect(checkBudget(post(transcript('e', [HARD + 1_000]), 'ok', 's2'), env, state)).toBeDefined();
  });

  it('非 implement 阶段要求按提示词输出结论；宿主机会话不管', () => {
    const p = transcript('other', [SOFT + 1_000]);
    expect(checkBudget(post(p), { ...env, SANDCASTLE_PHASE: 'review' }, new Map())).toContain('输出结论');
    expect(checkBudget(post(p), {}, new Map())).toBeUndefined();
  });

  it('verify 阶段（ADR 0019）：SOFT 要求截完手上这一项、已验的写进 .browser-check/RESULT.md、没验的标「未验」，不是 implement 的交接文案', () => {
    const p = transcript('verify-soft', [SOFT + 1_000]);
    const reason = checkBudget(post(p), { ...env, SANDCASTLE_PHASE: 'verify' }, new Map());
    expect(reason).toContain('.browser-check/RESULT.md');
    expect(reason).toContain('未验');
    expect(reason).not.toContain('sandcastle:handoff');
  });

  it('verify 阶段到 HARD 要求立刻结束', () => {
    const reason = checkBudget(post(transcript('verify-hard', [HARD + 1_000])), { ...env, SANDCASTLE_PHASE: 'verify' }, new Map());
    expect(reason).toContain('立刻');
    expect(reason).toContain('.browser-check/RESULT.md');
  });

  it('没有阶段名时 implement 与其他阶段的收尾要求都给', () => {
    const reason = checkBudget(post(transcript('nophase', [SOFT + 1_000])), { SANDCASTLE_PROFILE: 'glm' }, new Map());
    expect(reason).toContain('sandcastle:handoff');
    expect(reason).toContain('输出结论');
    // 通用文案的阶段列表里有 verify（编排脚本还是旧进程、没传阶段名时，verify 会话也要能对号入座）
    expect(reason).toContain('verify');
  });

  it('子代理里的工具调用不提醒（上下文另算）', () => {
    expect(checkBudget({ ...post(transcript('sub', [HARD + 1_000])), agent_id: 'a1' }, env, new Map())).toBeUndefined();
  });

  it('env 给了自定义阈值时按它们判：越过自定义 soft 才提醒、没越过不提醒，hard 和 total 也按环境变量', () => {
    const custom = { ...env, SANDCASTLE_BUDGET_SOFT: '50000', SANDCASTLE_BUDGET_HARD: '60000', SANDCASTLE_BUDGET_TOTAL: '70000' };
    expect(checkBudget(post(transcript('env-under', [49_000])), custom, new Map())).toBeUndefined();
    expect(checkBudget(post(transcript('env-over', [50_000 + 1_000])), custom, new Map())).toContain('（预算 70k）');
    expect(checkBudget(post(transcript('env-hard', [60_000 + 1_000])), custom, new Map())).toContain('立刻');
    // 合并后 soft ≥ hard 说明环境变量配坏了：三项整体回退常量（121k 照 SOFT 提醒且不是「立刻」、119k 不提醒）
    const crossed = { ...env, SANDCASTLE_BUDGET_SOFT: '200000', SANDCASTLE_BUDGET_HARD: '100000' };
    expect(checkBudget(post(transcript('env-crossed-under', [SOFT - 1_000])), crossed, new Map())).toBeUndefined();
    const overConst = checkBudget(post(transcript('env-crossed-over', [SOFT + 1_000])), crossed, new Map());
    expect(overConst).toBeDefined();
    expect(overConst).not.toContain('立刻');
  });

  it('某项环境变量不是正整数（空串、abc、0、负数、小数、1e5、12abc）时那一项单独回退常量', () => {
    const bad = ['', 'abc', '0', '-1', '1.5', '1e5', '12abc'];
    bad.forEach((v, i) => {
      expect(checkBudget(post(transcript(`env-bad${i}`, [SOFT + 1_000])), { ...env, SANDCASTLE_BUDGET_SOFT: v }, new Map())).toBeDefined();
      expect(checkBudget(post(transcript(`env-const${i}`, [SOFT - 1_000])), { ...env, SANDCASTLE_BUDGET_SOFT: v }, new Map())).toBeUndefined();
    });
  });

  it('提醒文案按 total 显示预算（k 取整）：缺省 150k、给了 SANDCASTLE_BUDGET_TOTAL 按它', () => {
    expect(checkBudget(post(transcript('copy-soft', [SOFT + 1_000])), env, new Map())).toContain('（预算 150k）');
    expect(checkBudget(post(transcript('copy-hard', [HARD + 1_000])), env, new Map())).toContain('接近 150k 预算上限');
    const custom = { ...env, SANDCASTLE_BUDGET_SOFT: '50000', SANDCASTLE_BUDGET_HARD: '60000', SANDCASTLE_BUDGET_TOTAL: '180000' };
    expect(checkBudget(post(transcript('copy-custom', [50_000 + 1_000])), custom, new Map())).toContain('（预算 180k）');
  });
});

describe('budgetFrom：从环境变量解析三项预算', () => {
  it('合法值按环境变量、某项缺失或非法时那一项回退常量、合并后 soft ≥ hard 时三项整体回退', () => {
    expect(budgetFrom({ SANDCASTLE_BUDGET_SOFT: '50000', SANDCASTLE_BUDGET_HARD: '60000', SANDCASTLE_BUDGET_TOTAL: '70000' })).toEqual({ soft: 50_000, hard: 60_000, total: 70_000 });
    expect(budgetFrom({})).toEqual({ soft: SOFT, hard: HARD, total: TOTAL });
    expect(budgetFrom({ SANDCASTLE_BUDGET_SOFT: 'abc' })).toEqual({ soft: SOFT, hard: HARD, total: TOTAL });
    expect(budgetFrom({ SANDCASTLE_BUDGET_HARD: '0', SANDCASTLE_BUDGET_TOTAL: '180000' })).toEqual({ soft: SOFT, hard: HARD, total: 180_000 });
    expect(budgetFrom({ SANDCASTLE_BUDGET_SOFT: '200000', SANDCASTLE_BUDGET_HARD: '100000' })).toEqual({ soft: SOFT, hard: HARD, total: TOTAL });
  });

  it('超长数字串经 Number() 是 Infinity，不算正整数：那一项回退常量而不是 fail-open 成硬线永不触发', () => {
    expect(budgetFrom({ SANDCASTLE_BUDGET_HARD: '9'.repeat(400) })).toEqual({ soft: SOFT, hard: HARD, total: TOTAL });
    expect(budgetFrom({ SANDCASTLE_BUDGET_SOFT: '9'.repeat(400), SANDCASTLE_BUDGET_TOTAL: '180000' })).toEqual({ soft: SOFT, hard: HARD, total: 180_000 });
  });
});

describe('checkBigOutput：单次过大的 Bash 输出提醒一次', () => {
  const big = { stdout: 'x'.repeat(32_001), stderr: '' };
  const bash = (tool_response: unknown, tool_name = 'Bash', session_id = 'b1') => ({ hook_event_name: 'PostToolUse', tool_name, session_id, tool_response });

  it('stdout + stderr 按字符数 / 4 估，超过 8k token 才提醒，文案给出写文件 + tail / grep 的写法', () => {
    expect(checkBigOutput(bash({ stdout: 'x'.repeat(32_000), stderr: '' }), env, new Map())).toBeUndefined();
    const reason = checkBigOutput(bash(big), env, new Map());
    expect(reason).toContain('tail');
    expect(reason).toContain('grep');
    expect(reason).toContain('写进文件');
    expect(checkBigOutput(bash({ stdout: '', stderr: 'e'.repeat(32_001) }), env, new Map())).toBeDefined();
    expect(checkBigOutput(bash({ stdout: 'x'.repeat(10_000), stderr: 'e'.repeat(10_000) }), env, new Map())).toBeUndefined();
  });

  it('取不到 stdout / stderr 字段时整个当字符串估', () => {
    expect(checkBigOutput(bash('y'.repeat(32_001)), env, new Map())).toBeDefined();
    expect(checkBigOutput(bash('y'.repeat(32_000)), env, new Map())).toBeUndefined();
    expect(checkBigOutput(bash({ lines: 'z'.repeat(40_000) }), env, new Map())).toBeDefined();
    expect(checkBigOutput(bash(undefined), env, new Map())).toBeUndefined();
  });

  it('同一会话只提醒一次；别的会话照常提醒', () => {
    const state = new Map();
    expect(checkBigOutput(bash(big, 'Bash', 's1'), env, state)).toBeDefined();
    expect(checkBigOutput(bash(big, 'Bash', 's1'), env, state)).toBeUndefined();
    expect(checkBigOutput(bash(big, 'Bash', 's2'), env, state)).toBeDefined();
  });

  it('非 Bash 工具、子代理（有 agent_id）、没设 SANDCASTLE_PROFILE 都不提醒', () => {
    expect(checkBigOutput(bash(big, 'Read'), env, new Map())).toBeUndefined();
    expect(checkBigOutput({ ...bash(big), agent_id: 'a1' }, env, new Map())).toBeUndefined();
    expect(checkBigOutput(bash(big), {}, new Map())).toBeUndefined();
  });
});

describe('checkStop：结束时还有没取回结果的后台任务就拦下（#846）', () => {
  const stop = (transcript_path: string, session_id = 'st1', extra: object = {}) => ({ hook_event_name: 'Stop', session_id, transcript_path, ...extra });
  const retrieved = (tool: string, input: object, file: string) => stopTranscript(file, [bgUse(`toolu_${file}`, tool, input)]);

  it('后台 Bash 启动但没取回结果、最后消息无完成信号 → 拦下，reason 带标记且 state 计数加一', () => {
    const state = new Map();
    const reason = checkStop(stop(stopTranscript('stop-block')), env, state);
    expect(reason).toContain('流水线会话一轮就结束');
    expect(reason).toContain('前台等结果');
    expect(reason).toContain('4 分钟');
    expect(reason).toContain('（sandcastle:stop-blocked）');
    expect(state.get('stop:st1')).toBe(1);
  });

  it('后台 Agent（run_in_background）同样算启动 → 拦下', () => {
    const p = transcript('stop-agent', [10_000], [
      bgUse('toolu_ag', 'Agent', { prompt: '跑整套测试', run_in_background: true }),
      bgResult('toolu_ag', 'Agent launched in background (id: agent_3)'),
    ]);
    expect(checkStop(stop(p), env, new Map())).toBeDefined();
  });

  it('最后一条 assistant 文本有完成信号 → 放行：implement 的 COMPLETE 与 verify 的 VERIFIED', () => {
    expect(checkStop(stop(stopTranscript('stop-complete', [finalText('做完了 <promise>COMPLETE</promise>')])), env, new Map())).toBeUndefined();
    expect(checkStop(stop(stopTranscript('stop-verified', [finalText('<promise>VERIFIED</promise>')])), { ...env, SANDCASTLE_PHASE: 'verify' }, new Map())).toBeUndefined();
    // NEEDS_DECISION 也是完成信号
    expect(checkStop(stop(stopTranscript('stop-nd', [finalText('<promise>NEEDS_DECISION</promise>')])), env, new Map())).toBeUndefined();
    // 完成信号只看最后一条 assistant 消息：倒数第二条有、最后一条没有 → 照拦
    expect(checkStop(stop(stopTranscript('stop-stale', [finalText('<promise>COMPLETE</promise>'), bgUse('toolu_bg2')])), env, new Map())).toBeDefined();
  });

  it('后台任务已取回 → 放行：task-notification 提到该 id、BashOutput 带该 id、Read 或 Bash 命令里出现输出文件路径', () => {
    expect(checkStop(stop(stopTranscript('stop-notify', [notification('<task-notification>\nBackground command exited\nShell ID: bash_1\n</task-notification>')])), env, new Map())).toBeUndefined();
    expect(checkStop(stop(retrieved('BashOutput', { bash_id: 'bash_1' }, 'stop-bashoutput')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(retrieved('Read', { file_path: '/tmp/t.log' }, 'stop-read')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(retrieved('Bash', { command: 'tail -n 20 /tmp/t.log' }, 'stop-bashgrep')), env, new Map())).toBeUndefined();
    // 只是别的任务的 id / 别的文件不算取回 → 照拦
    expect(checkStop(stop(retrieved('BashOutput', { bash_id: 'bash_9' }, 'stop-other')), env, new Map())).toBeDefined();
  });

  it('Claude Code 现行的启动结果（with ID: <id>、Output is being written to: <…>.output）：TaskOutput / Read / tail 取回放行，不取回照拦', () => {
    const real = 'Command running in background with ID: b8x2k3. Output is being written to: /tmp/claude/-ws/tasks/b8x2k3.output';
    const realTranscript = (file: string, extra: object[] = []) => transcript(file, [10_000], [bgUse('toolu_bg'), bgResult('toolu_bg', real), ...extra]);
    const realRetrieved = (tool: string, input: object, file: string) => realTranscript(file, [bgUse(`toolu_${file}`, tool, input)]);
    expect(checkStop(stop(realRetrieved('TaskOutput', { task_id: 'b8x2k3' }, 'stop-real-taskoutput')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(realRetrieved('Read', { file_path: '/tmp/claude/-ws/tasks/b8x2k3.output' }, 'stop-real-read')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(realRetrieved('Bash', { command: 'tail -50 /tmp/claude/-ws/tasks/b8x2k3.output' }, 'stop-real-tail')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(realTranscript('stop-real-block')), env, new Map())).toBeDefined();
  });

  it('TaskStop 停掉该任务、Monitor 的 input 带该任务 id 或输出文件路径 → 放行；带别的 id 照拦', () => {
    const real = 'Command running in background with ID: b8x2k3. Output is being written to: /tmp/claude/-ws/tasks/b8x2k3.output';
    const after = (tool: string, input: object, file: string) => transcript(file, [10_000], [bgUse('toolu_bg'), bgResult('toolu_bg', real), bgUse(`toolu_${file}`, tool, input)]);
    expect(checkStop(stop(after('TaskStop', { task_id: 'b8x2k3' }, 'stop-taskstop')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(after('Monitor', { task_id: 'b8x2k3' }, 'stop-monitor-id')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(after('Monitor', { command: 'tail -f /tmp/claude/-ws/tasks/b8x2k3.output' }, 'stop-monitor-out')), env, new Map())).toBeUndefined();
    expect(checkStop(stop(after('TaskStop', { task_id: 'zz9' }, 'stop-taskstop-other')), env, new Map())).toBeDefined();
    expect(checkStop(stop(after('Monitor', { command: 'tail -f /tmp/other.log' }, 'stop-monitor-other')), env, new Map())).toBeDefined();
  });

  it('attachment 形态的完成通知（queued_command 的 prompt 带 <task-notification>）也算取回：提到该 id 放行，认不出结构的 attachment 不算取回', () => {
    const real = 'Command running in background with ID: b8x2k3. Output is being written to: /tmp/claude/-ws/tasks/b8x2k3.output';
    const attachment = (attachment: object) => ({ type: 'attachment', attachment });
    const withAttachment = (file: string, extra: object[]) => transcript(file, [10_000], [bgUse('toolu_bg'), bgResult('toolu_bg', real), ...extra]);
    const queued = attachment({ type: 'queued_command', prompt: '<task-notification>\n<task-id>b8x2k3</task-id>\n<status>completed</status>\n</task-notification>' });
    expect(checkStop(stop(withAttachment('stop-attach-prompt', [queued])), env, new Map())).toBeUndefined();
    const inContent = attachment({ type: 'queued_command', content: [{ type: 'text', text: '<task-notification><task-id>b8x2k3</task-id></task-notification>' }] });
    expect(checkStop(stop(withAttachment('stop-attach-content', [inContent])), env, new Map())).toBeUndefined();
    const other = attachment({ type: 'queued_command', prompt: '<task-notification><task-id>zz9</task-id></task-notification>' });
    expect(checkStop(stop(withAttachment('stop-attach-other', [other])), env, new Map())).toBeDefined();
    const odd = attachment({ type: 'something', prompt: 42 });
    expect(checkStop(stop(withAttachment('stop-attach-odd', [odd, { type: 'attachment' }])), env, new Map())).toBeDefined();
    // 没取到 id 的任务：任何一条 attachment 通知都算取回
    const noId = transcript('stop-attach-noid', [10_000], [bgUse('toolu_bg'), bgResult('toolu_bg', 'running in background'), attachment({ type: 'queued_command', prompt: '<task-notification>exited</task-notification>' })]);
    expect(checkStop(stop(noId), env, new Map())).toBeUndefined();
  });

  it('启动结果认不出 id 时，任何一条 task-notification 都算取回 → 放行', () => {
    const p = transcript('stop-noid', [10_000], [
      bgUse('toolu_bg'),
      bgResult('toolu_bg', 'running in background'),
      notification('<task-notification>exited with code 0</task-notification>'),
    ]);
    expect(checkStop(stop(p), env, new Map())).toBeUndefined();
  });

  it('stop_hook_active 为 true → 放行；同一会话拦满 2 次 → 放行，没满照拦', () => {
    const p = stopTranscript('stop-active');
    expect(checkStop(stop(p, 'st2', { stop_hook_active: true }), env, new Map())).toBeUndefined();
    const state = new Map();
    expect(checkStop(stop(p, 'st3'), env, state)).toBeDefined();
    expect(checkStop(stop(p, 'st3'), env, state)).toBeDefined();
    expect(state.get('stop:st3')).toBe(2);
    expect(checkStop(stop(p, 'st3'), env, state)).toBeUndefined();
    const preset = new Map([['stop:st4', 2]]);
    expect(checkStop(stop(p, 'st4'), env, preset)).toBeUndefined();
    expect(preset.get('stop:st4')).toBe(2);
  });

  it('无 SANDCASTLE_PROFILE、子代理（有 agent_id）→ 放行', () => {
    const p = stopTranscript('stop-noenv');
    expect(checkStop(stop(p), {}, new Map())).toBeUndefined();
    expect(checkStop(stop(p, 'st5', { agent_id: 'a1' }), env, new Map())).toBeUndefined();
  });

  it('到 HARD 线 → 放行（预算提醒接管）', () => {
    const p = transcript('stop-hard', [HARD], [bgUse('toolu_bg'), bgResult('toolu_bg', BG_RESULT)]);
    expect(checkStop(stop(p), env, new Map())).toBeUndefined();
  });

  it('只在 implement、verify 或没传阶段名时生效：review 放行', () => {
    const p = stopTranscript('stop-review');
    expect(checkStop(stop(p), { ...env, SANDCASTLE_PHASE: 'review' }, new Map())).toBeUndefined();
    expect(checkStop(stop(p), { ...env, SANDCASTLE_PHASE: 'prep' }, new Map())).toBeUndefined();
    expect(checkStop(stop(p), { SANDCASTLE_PROFILE: 'glm' }, new Map())).toBeDefined();
    expect(checkStop(stop(p), { ...env, SANDCASTLE_PHASE: 'verify' }, new Map())).toBeDefined();
  });

  it('transcript 读不到 → 放行；解析失败的行跳过、其余照判', () => {
    expect(checkStop(stop(join(dir, 'missing-stop.jsonl')), env, new Map())).toBeUndefined();
    const p = stopTranscript('stop-broken');
    appendFileSync(p, '{broken json line\n');
    expect(checkStop(stop(p), env, new Map())).toBeDefined();
  });
});

describe('作为 hook 运行', () => {
  const run = (input: object, extraEnv: Record<string, string>) =>
    spawnSync('node', [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH, ...extraEnv } });

  it('PreToolUse 拦图片时退出码 2、原因写在 stderr', () => {
    const r = run({ hook_event_name: 'PreToolUse', tool_input: { file_path: '/w/a.png' } }, { ...env, SANDCASTLE_NO_IMAGES: '1' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('看不到图片');
  });

  it('PostToolUse 到预算时输出 decision: block；没到时什么都不输出', () => {
    const over = run({ hook_event_name: 'PostToolUse', session_id: `run-${Date.now()}`, transcript_path: transcript('run', [HARD]), tool_response: 'ok' }, env);
    expect(over.status).toBe(0);
    expect(JSON.parse(over.stdout)).toMatchObject({ decision: 'block' });
    const under = run({ hook_event_name: 'PostToolUse', session_id: 'u', transcript_path: transcript('u', [10_000]), tool_response: 'ok' }, env);
    expect(under.stdout).toBe('');
  });

  it('预算提醒和大输出提醒同一次触发时合成一条输出，两段都在；之后同一会话不再提醒', () => {
    const sid = `run-both-${Date.now()}`;
    const input = { hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcript('both', [SOFT - 10_000]), tool_name: 'Bash', tool_response: { stdout: 'x'.repeat(40_000), stderr: '' } };
    const out = JSON.parse(run(input, env).stdout);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('收尾');
    expect(out.reason).toContain('大输出');
    expect(out.reason).toContain('\n\n');
    // 预算没到 STEP、大输出已提醒过，第二次两条都不出
    expect(run(input, env).stdout).toBe('');
  });

  it('没到预算时只有大输出一段也输出 decision: block，同一会话第二次不再提醒', () => {
    const sid = `run-big-${Date.now()}`;
    const input = { hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcript('bigonly', [SOFT - 50_000]), tool_name: 'Bash', tool_response: { stdout: 'x'.repeat(36_000), stderr: '' } };
    const out = JSON.parse(run(input, env).stdout);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('大输出');
    expect(out.reason).not.toContain('收尾');
    expect(run(input, env).stdout).toBe('');
  });

  it('Stop：没取回的后台任务且无完成信号时输出 decision: block、reason 带 sandcastle:stop-blocked；同一会话拦满 2 次后放行', () => {
    const sid = `run-stop-${Date.now()}`;
    const statePath = join(dir, 'stop-state.json');
    const input = { hook_event_name: 'Stop', session_id: sid, transcript_path: stopTranscript('run-stop') };
    const e = { ...env, SANDCASTLE_CONTEXT_STATE: statePath };
    const first = JSON.parse(run(input, e).stdout);
    expect(first).toMatchObject({ decision: 'block' });
    expect(first.reason).toContain('sandcastle:stop-blocked');
    // 第二次照拦（还有没取回的任务），第三次拦满 2 次放行、什么都不输出
    expect(JSON.parse(run(input, e).stdout)).toMatchObject({ decision: 'block' });
    expect(run(input, e).stdout).toBe('');
    expect(JSON.parse(readFileSync(statePath, 'utf8'))[`stop:${sid}`]).toMatchObject({ v: 2 });
  });

  it('Stop：有完成信号或后台任务都已取回时放行、什么都不输出', () => {
    const done = run(
      { hook_event_name: 'Stop', session_id: `run-stop-done-${Date.now()}`, transcript_path: stopTranscript('run-stop-done', [finalText('<promise>COMPLETE</promise>')]) },
      env,
    );
    expect(done.status).toBe(0);
    expect(done.stdout).toBe('');
    const retrieved = run(
      { hook_event_name: 'Stop', session_id: `run-stop-retrieved-${Date.now()}`, transcript_path: stopTranscript('run-stop-retrieved', [notification('<task-notification>\nShell ID: bash_1\n</task-notification>')]) },
      env,
    );
    expect(retrieved.stdout).toBe('');
  });

  it('Stop：transcript_path 指向目录（读文件出错）时放行：退出 0、stdout 与 stderr 都为空', () => {
    const r = run({ hook_event_name: 'Stop', session_id: `run-stop-dir-${Date.now()}`, transcript_path: mkdtempSync(join(tmpdir(), 'ctx-hook-dir-')) }, env);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  // 不经 JSON.stringify，直接把原始字符串喂给 stdin（#803）
  const runRaw = (raw: string, extraEnv: Record<string, string>) =>
    spawnSync('node', [HOOK], { input: raw, encoding: 'utf8', env: { PATH: process.env.PATH, ...extraEnv } });

  it('stdin 非 JSON、空串、null、数组时退出码 0、stdout 为空', () => {
    for (const raw of ['not json', '', 'null', '[1]']) {
      const r = runRaw(raw, env);
      expect(r.status, `stdin=${JSON.stringify(raw)}`).toBe(0);
      expect(r.stdout).toBe('');
    }
  });

  it('状态文件写入时裁掉超过 7 天的键、旧格式裸值键当过期，1 天前的键和刚写的键保留', () => {
    const p = join(dir, 'prune-state.json');
    const day = 24 * 3600 * 1000;
    const tRecent = Date.now() - day;
    writeFileSync(
      p,
      JSON.stringify({
        'img:stale': { v: '/w/old.png', t: Date.now() - 8 * day },
        'img:bare': '/w/bare.png', // 旧格式裸值：没有 { v, t } 包装 / old-format bare value without the { v, t } wrapper
        'img:recent': { v: '/w/recent.png', t: tRecent },
      }),
    );
    const r = run(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/w/new.png' }, agent_id: 'checker', agent_type: 'screenshot-checker' },
      { ...env, SANDCASTLE_NO_IMAGES: '1', SANDCASTLE_CONTEXT_STATE: p },
    );
    expect(r.status).toBe(0);
    const saved = JSON.parse(readFileSync(p, 'utf8'));
    expect(saved['img:stale']).toBeUndefined();
    expect(saved['img:bare']).toBeUndefined();
    expect(saved['img:recent']).toEqual({ v: '/w/recent.png', t: tRecent }); // 没动的键沿用原时间戳 / untouched keys keep their original timestamp
    expect(saved['img:checker']).toMatchObject({ v: '/w/new.png' }); // 本次调用刚写的键 / the key written by this very call
    expect(saved['img:checker'].t).toBeGreaterThanOrEqual(Date.now() - 60_000);
  });

  it('值与 load 时不同的键把更新时间刷成 now，6 天前最后一次写、这次又写的键不被裁掉', () => {
    const p = join(dir, 'refresh-state.json');
    const day = 24 * 3600 * 1000;
    writeFileSync(p, JSON.stringify({ r1: { v: 90_000, t: Date.now() - 6 * day } }));
    const startedAt = Date.now();
    const r = run(
      { hook_event_name: 'PostToolUse', session_id: 'r1', transcript_path: transcript('refresh', [HARD + 1_000]), tool_response: 'ok' },
      { ...env, SANDCASTLE_CONTEXT_STATE: p },
    );
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ decision: 'block' }); // 预算提醒真的触发过、键被改写 / the budget reminder did fire and rewrote the key
    const saved = JSON.parse(readFileSync(p, 'utf8'));
    expect(saved.r1.v).not.toBe(90_000);
    expect(saved.r1.t).toBeGreaterThanOrEqual(startedAt);
  });

  it('状态文件是 null、坏 JSON、数组时照常运行、退出 0', () => {
    for (const [i, content] of ['null', 'not json', '[]'].entries()) {
      const p = join(dir, `bad-state-${i}.json`);
      writeFileSync(p, content);
      const r = run({ hook_event_name: 'PreToolUse', tool_input: { file_path: '/w/a.ts' } }, { ...env, SANDCASTLE_CONTEXT_STATE: p });
      expect(r.status, `content=${content}`).toBe(0);
      expect(r.stdout).toBe('');
    }
  });
});
