// .claude/hooks/sandcastle-context.mjs：Sandcastle 沙箱里的上下文预算守卫（主模型看不到图时读图交给 screenshot-checker、到预算要求收尾交接）
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 钩子是 .mjs，没有类型声明
import { HARD, SOFT, checkBigOutput, checkBudget, checkRead, lastContext } from '../claude/hooks/sandcastle-context.mjs';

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
});
