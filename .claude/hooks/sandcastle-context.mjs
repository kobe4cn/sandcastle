// .claude/hooks/sandcastle-context.mjs —— Sandcastle 沙箱里的上下文预算守卫（由 sandpipe onboard 装进项目）
// 只在 SANDCASTLE_PROFILE 有值时生效（编排脚本给容器里的 claude 设的），宿主机上的会话不受影响。
//
// PreToolUse(Read)：档案标了 SANDCASTLE_NO_IMAGES=1（主模型看不到图片，如 glm-5.3）时，主线程读图片一律拦下：
//   看不到还照样计 token，一张 1280×720 截图约 6–7 万，一下就能把会话撑过 150k。
//   看图交给 screenshot-checker 子代理（.claude/agents/screenshot-checker.md，model: haiku，档案可把 haiku 映射到能看图的模型），
//   每个子代理只许读一张图，自己的上下文也不过 150k。子代理里触发的 hook 输入带 agent_id / agent_type，主线程没有。
// PostToolUse(*)：从会话记录取最近一条 assistant 消息的上下文（输入 + 缓存写 + 缓存读），加上刚返回的工具结果估算，
//   到 SOFT 时要求收尾：implement 验收标准都做完的照常输出 COMPLETE（不然会多开一次只用来确认的会话，2026-11-25 #1274），
//   没做完的按四节格式在 issue 上发交接评论（#770），交给下一个全新会话（3 次会话做不完退回 prep 拆议题）；verify（ADR 0019）
//   把手上这一项截完、已验的写进 .browser-check/RESULT.md、没验的标「未验」（按不通过打回 revise）；到 HARD 时要求立刻结束。
//   同一会话每多 STEP 才再提醒一次，避免每次工具调用都刷屏。
// PostToolUse(Bash)：单次输出（stdout + stderr）按 4 字符 1 token 估超过 8k 时提醒一次「输出写进文件、再 tail / grep 局部看」（#792，#771 决定 1A/2），
//   每个会话只提醒一次、不改写命令、不加配置项；和预算提醒同一次调用触发时两段合成一条输出。/4 与预算的 /3 是两个口径，别合并。
// Stop：流水线会话要结束时（只在有 SANDCASTLE_PROFILE、主线程、SANDCASTLE_PHASE 是 implement / verify 或没传时生效），最后一条 assistant 文本没有完成信号
//   （<promise>COMPLETE / NEEDS_DECISION / VERIFIED</promise>）而本会话还有启动了没取回结果的后台任务（run_in_background 的 Bash / Agent：扫会话记录末尾，tool_use 记启动、
//   启动的 tool_result 里提取后台任务 id（bash_1 这类）与输出文件路径；之后出现 task-notification（user 文本或 attachment 通知，没提取到 id 时任何一条都算）、带该 id 的 BashOutput / TaskOutput / KillShell / TaskStop、
//   input 带该 id 或输出文件的 Monitor、读或 grep 输出文件路径都算已取回），返回 decision: block 叫模型前台等结果再收尾，reason 末尾带 sandcastle:stop-blocked 标记（#845）；
//   同一会话最多拦 2 次（state 键 stop:<session_id>），判不准（transcript 读不到、行解析失败、形状认不出、到硬线）一律放行。
// 健壮性（#803）：stdin 不是合法 JSON（或解析出来不是对象）时安静退出 0、不输出任何东西；状态文件每个键带最近更新时间，写盘时裁掉超过 7 天没更新的键，旧格式键当过期处理。
// .claude/hooks/sandcastle-context.mjs: context budget guard inside the Sandcastle sandbox (installed into projects by sandpipe onboard).
// Only active when SANDCASTLE_PROFILE is set (the pipeline sets it for claude in the container); host sessions are unaffected.
// PreToolUse(Read): when the profile sets SANDCASTLE_NO_IMAGES=1 (the main model can't see images, e.g. glm-5.3), the main thread may not read images:
//   they still cost tokens unseen, about 60–70k for a 1280×720 screenshot, enough to push a session past 150k at once.
//   Images go to the screenshot-checker subagent (.claude/agents/screenshot-checker.md, model: haiku; profiles can map haiku to a vision model),
//   each subagent may read only one image, keeping its own context under 150k. Hook input from subagents carries agent_id / agent_type; the main thread's doesn't.
// PostToolUse(*): estimate context from the latest assistant message in the transcript (input + cache write + cache read) plus the tool result just returned;
//   at SOFT, ask to wrap up: implement sessions that finished every acceptance criterion still output COMPLETE (otherwise an extra session opens just to confirm, 2026-11-25 #1274),
//   unfinished work is handed to a fresh session via a four-section handoff comment on the issue (#770) (after 3 sessions it goes back to prep to be split); verify (ADR 0019) finishes the item
//   at hand, writes what it verified into .browser-check/RESULT.md and marks the rest "unverified" (which counts as failed and sends the ticket back to revise); at HARD, ask to stop immediately.
//   Within one session, remind again only every STEP more, so not every tool call is flooded.
// PostToolUse(Bash): when a single output (stdout + stderr) exceeds about 8k tokens at 4 characters per token, remind once to write output into a file and view it with tail / grep (#792, #771 decisions 1A/2),
//   only once per session, without rewriting commands or adding a config option; when it fires on the same call as the budget reminder, both are merged into one message. The /4 estimate is separate from the budget's /3; do not merge them.
// Stop: when a pipeline session is about to end (only active with SANDCASTLE_PROFILE set, on the main thread, and with SANDCASTLE_PHASE implement / verify or unset), and the last assistant text carries no completion signal
//   (<promise>COMPLETE / NEEDS_DECISION / VERIFIED</promise>) while the session still has a background task (Bash / Agent with run_in_background) whose result was never retrieved: scan the transcript tail, record starts from tool_use,
//   and extract the background task id (bash_1 and the like) and the output file path from the start's tool_result; afterwards a task-notification (user text or an attachment notice; any one counts when no id was extracted), a BashOutput / TaskOutput / KillShell / TaskStop call carrying that id,
//   a Monitor whose input carries the id or output file, or reading / grepping the output file all count as retrieved. Return decision: block so the model waits for the result in the foreground before wrapping up, with a sandcastle:stop-blocked marker at the end of the reason (#845);
//   at most 2 blocks per session (state key stop:<session_id>), and anything undecidable (unreadable transcript, unparseable line, unrecognized shape, hard line reached) allows the stop.
// Robustness (#803): stdin that is not valid JSON (or does not parse to an object) exits quietly with code 0 and no output; each state key carries its last-update time and keys idle for over 7 days are pruned on write, with old-format keys counted as expired.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';

// 预算兜底值：SANDCASTLE_BUDGET_* 环境变量缺失或非法时才用（正常路径的阈值由 budgetFrom 从环境变量解析，#824、#825）。必须与 src/models.ts 的 BUDGET_DEFAULTS 相等，测试钉住两边不漂移。
// Budget fallbacks, used only when the SANDCASTLE_BUDGET_* env vars are missing or invalid (on the normal path budgetFrom parses the thresholds from the env vars, #824, #825). Must equal BUDGET_DEFAULTS in src/models.ts — a test pins the two together.
export const SOFT = 120_000;
export const HARD = 140_000;
export const TOTAL = 150_000;
const STEP = 10_000;
const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/**
 * 从环境变量解析软线、硬线和总预算：某一项缺失或不是正整数时那一项用兜底常量；合并后 soft ≥ hard 说明环境变量配坏了，三项整体回退常量。
 * 必须先用 /^\d+$/ 匹配再 Number()：Number('') 是 0、Number('1e5') 是整数、parseInt('12abc') 是 12，都会把坏值当好值；
 * 超长数字串 Number() 会是 Infinity，还要 Number.isSafeInteger 挡住（Infinity 过了 > 0，硬线就永不触发，2026-12-16 PR #830）。
 * Parse soft, hard and total from the env vars: a missing or non-positive-integer item falls back to its constant; if soft >= hard after merging, the env vars are misconfigured and all three fall back.
 * Match with /^\d+$/ before Number(): Number('') is 0, Number('1e5') is an integer, parseInt('12abc') is 12 — each would take a broken value as good;
 * a very long digit string turns into Infinity, so Number.isSafeInteger must also hold (Infinity passes > 0 and the hard line would never fire, 2026-12-16 PR #830).
 */
export function budgetFrom(env) {
  const pick = (raw, fallback) => {
    const n = /^\d+$/.test(raw ?? '') ? Number(raw) : 0;
    return Number.isSafeInteger(n) && n > 0 ? n : fallback;
  };
  const soft = pick(env.SANDCASTLE_BUDGET_SOFT, SOFT);
  const hard = pick(env.SANDCASTLE_BUDGET_HARD, HARD);
  const total = pick(env.SANDCASTLE_BUDGET_TOTAL, TOTAL);
  return soft < hard ? { soft, hard, total } : { soft: SOFT, hard: HARD, total: TOTAL };
}

/**
 * 读文件末尾 tailBytes 字节的文本；路径为空、文件不存在或读不了返回 undefined。会话记录可能有几 MB，只读末尾（lastContext 和 Stop 的后台任务扫描共用）。
 * Reads the last tailBytes bytes of a file as text; undefined for an empty path, a missing file or a read error. Transcripts can be several MB, so only the tail is read (shared by lastContext and the Stop background-task scan).
 */
function readTail(transcriptPath, tailBytes = 512 * 1024) {
  if (!transcriptPath || !existsSync(transcriptPath)) return undefined;
  // 读取整体包在 try 里：路径是目录（EISDIR）、没权限等任何异常都返回 undefined，调用方按「读不到」放行，不让 hook 打 stack 退 1。
  // The whole read sits in a try: any error (a directory path with EISDIR, no permission…) returns undefined so callers treat it as unreadable and allow, instead of the hook printing a stack and exiting 1.
  try {
    const size = statSync(transcriptPath).size;
    const len = Math.min(size, tailBytes);
    const buf = Buffer.alloc(len);
    const fd = openSync(transcriptPath, 'r');
    try {
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
    return buf.toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * 会话记录尾部最近一条带 usage 的 assistant 消息的上下文大小；读不到返回 0。只读文件末尾，记录可能有几 MB。
 * Context size of the latest assistant message with usage at the end of the transcript; 0 if unreadable. Reads only the tail, since transcripts can be several MB.
 */
export function lastContext(transcriptPath, tailBytes = 512 * 1024) {
  const tail = readTail(transcriptPath, tailBytes);
  if (tail === undefined) return 0;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    try {
      const o = JSON.parse(lines[i]);
      const u = o.type === 'assistant' && o.message?.model !== '<synthetic>' ? o.message?.usage : undefined;
      if (u) return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    } catch {
      // 截断的第一行或损坏的行 / A truncated first line or a broken line
    }
  }
  return 0;
}

/**
 * 刚返回的工具结果大约多少 token：按 3 个字符 1 个 token 粗估（中文偏多时偏保守）。
 * Rough token count of the tool result just returned: 3 characters per token (conservative for lots of Chinese).
 */
// 改文件的工具：hook 收到的 tool_response 带整份原文件（originalFile）和补丁，模型实际只看到一句「已修改」，按 0 算。
//   不排除的话，改一下 test/CATALOG.md 这种大文件就会被估成 +60k，误报收尾（2026-11-24 #1268 实际 56k 时被报成 116k）。
// Editing tools: the hook's tool_response carries the whole original file (originalFile) plus the patch, but the model only sees "file edited", so count 0.
// Otherwise editing a big file like test/CATALOG.md is estimated at +60k and triggers a false wrap-up (2026-11-24 #1268 was 56k but reported as 116k).
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
export const resultTokens = (response, toolName) =>
  EDIT_TOOLS.has(toolName) ? 0 : Math.ceil(JSON.stringify(response ?? '').length / 3);

const k = (n) => `${Math.round(n / 1000)}k`;

export const CHECKER = 'screenshot-checker';

/**
 * 返回要拦下的原因；不用拦返回 undefined。state 记每个看图子代理已经读过的图片。
 * Reason to block, or undefined when not blocked. state records the images each vision subagent has read.
 */
export function checkRead(input, env, state = new Map()) {
  if (!env.SANDCASTLE_PROFILE || env.SANDCASTLE_NO_IMAGES !== '1') return undefined;
  const file = String(input.tool_input?.file_path ?? '');
  if (!IMAGE.test(file)) return undefined;
  if (input.agent_id && input.agent_type === CHECKER) {
    const key = `img:${input.agent_id}`;
    const seen = state.get(key);
    if (seen && seen !== file) return `Blocked: 每个 ${CHECKER} 只看一张图（已看过 ${seen}），一张约 7 万 token，两张就逼近 150k。只就这一张输出结论；别的截图由主会话另起一个 ${CHECKER}。`;
    state.set(key, file);
    return undefined;
  }
  return (
    `Blocked: 当前模型档案（${env.SANDCASTLE_PROFILE}）的主模型看不到图片，读 ${file} 不会有任何信息，却会占用约 7 万 token 上下文。` +
    `看截图用 Agent 工具起 subagent_type: "${CHECKER}"，一次一张，prompt 里给截图路径和要核对的点（Browser check 条目、项目的页面约定）；几张截图可以在同一条消息里并行起几个。` +
    '它回文字结论，不占你的上下文。文字也能核对的（文案、结构、class、尺寸）先用 `playwright-cli snapshot` / `eval`。'
  );
}

/**
 * 返回给 agent 的收尾要求；还没到预算返回 undefined。state 记这个会话上次在多大时提醒过。
 * Wrap-up request for the agent, or undefined when under budget. state records the size at which this session was last reminded.
 */
export function checkBudget(input, env, state) {
  if (!env.SANDCASTLE_PROFILE || input.agent_id) return undefined; // 子代理的上下文另算，它的结论回到主线程时由 Agent 工具的 PostToolUse 计入 / a subagent's context is counted separately; its result counts toward the main thread via the Agent tool's PostToolUse
  const { soft, hard, total } = budgetFrom(env);
  const ctx = lastContext(input.transcript_path) + resultTokens(input.tool_response, input.tool_name);
  if (ctx < soft) return undefined;
  const last = state.get(input.session_id) ?? 0;
  if (last && ctx < last + STEP && !(ctx >= hard && last < hard)) return undefined;
  state.set(input.session_id, ctx);
  const phase = env.SANDCASTLE_PHASE ?? '';
  const impl =
    '收尾：验收标准如果都已做完、相关测试通过，提交后照常输出 <promise>COMPLETE</promise>，不要再开始新的检查或改动。' +
    '还有没做完的：先把已经能通过测试的改动提交（提交信息写明完成了哪些验收标准），再 `git rev-parse HEAD` 取完整 sha，在 issue 上发交接评论——第一行照提示词写模型档案行，标记 `<!-- sandcastle:handoff head=<sha> -->` 放在档案行之后，然后按顺序写四节：`### 已改`（改了哪些文件 / 函数）、`### 验收标准`（逐条 ✅/🟡/⬜ 加一句原因）、`### 下一步`（有序的 file:line 和要做什么）、`### 坑`（没有写「无」）；发完结束会话，**这时不要输出 <promise>COMPLETE</promise>**。下一个全新会话会按这条交接评论接着做；3 次会话仍做不完，prep 会把剩下的拆成更小的议题。';
  // verify（ADR 0019）的收尾：验收项做一半也要让 RESULT.md 完整——没验的标「未验」，门槛按不通过打回 revise 重验
  // verify's (ADR 0019) wrap-up: even a half-done verification leaves RESULT.md complete — unverified items are marked so, and the gate sends them back to revise as failures
  const verify =
    '收尾：不再开始新的验收项，把手上这一项截完，已验完的结论写进 .browser-check/RESULT.md；还没验到的项在 RESULT.md 里逐条标「未验」（按验收不通过处理，会打回 revise 重验），把能通过的改动（自己沉淀的 e2e 用例）提交，然后结束会话。';
  const other = '收尾：不再开始新的探索或改动，把手上这一项做完、提交，按提示词的要求输出结论；没来得及看的部分在输出里写明，交给下一轮。';
  // 没有阶段名（编排脚本还是旧进程，没传 SANDCASTLE_PHASE）时几种都给，由 agent 按自己的任务对号入座
  // Without a phase name (the pipeline is an old process that doesn't pass SANDCASTLE_PHASE), give each kind, and the agent picks the one matching its task
  let handoff;
  if (phase === 'implement') handoff = impl;
  else if (phase === 'verify') handoff = verify;
  else if (phase) handoff = other;
  else handoff = `若你在实现一个议题（implement）——${impl}若是验证一个议题（verify）——${verify}若是其他阶段（prep / review / revise / fix / rebase / re-review）——${other}`;
  const level = ctx >= hard ? `已到 ${k(ctx)}，接近 ${k(total)} 预算上限，立刻` : `已到约 ${k(ctx)}（预算 ${k(total)}），现在`;
  return `上下文预算：本会话上下文${level}${handoff}之后只读必要的几行（grep -n / sed -n 小范围），不要再整读文件或跑输出很长的命令。`;
}

// 单次大输出的阈值：固定 8k token（#771 决定 1A），不加配置项。
// Threshold for one oversized output: a fixed 8k tokens (#771 decision 1A), no config option.
const BIG_OUTPUT_TOKENS = 8_000;

/**
 * Bash 单次输出（stdout + stderr）按 4 个字符 1 个 token 估的 token 数。和 resultTokens 的 / 3 是两个口径（预算估算在用），别合并。
 * Token estimate of a single Bash output (stdout + stderr) at 4 characters per token. Separate from resultTokens' / 3 (used by the budget), do not merge them.
 */
// tool_response 通常是 { stdout, stderr }；取不到这两个字段时整个当字符串估。
// The tool_response is usually { stdout, stderr }; without those fields, estimate the whole thing as a string.
const bigOutputTokens = (response) => {
  const r = response ?? '';
  let text;
  if (r && typeof r === 'object' && (typeof r.stdout === 'string' || typeof r.stderr === 'string')) {
    text = String(r.stdout ?? '') + String(r.stderr ?? '');
  } else {
    text = typeof r === 'string' ? r : JSON.stringify(r);
  }
  return Math.ceil(text.length / 4);
};

/**
 * 返回大输出提醒（输出写进文件、再用 tail / grep 局部看）；非 Bash、没超限、本会话已提醒过返回 undefined。state 记每个会话提醒过没有（键 big:<session_id>）。
 * Big-output reminder (write output into a file, then view it with tail / grep); undefined for non-Bash, under the limit, or already reminded this session. state records whether each session was reminded (key big:<session_id>).
 */
export function checkBigOutput(input, env, state) {
  if (!env.SANDCASTLE_PROFILE || input.agent_id) return undefined; // 与预算提醒同条件：子代理的上下文另算 / same conditions as the budget reminder: a subagent's context is counted separately
  if (input.tool_name !== 'Bash') return undefined;
  const tokens = bigOutputTokens(input.tool_response);
  if (tokens <= BIG_OUTPUT_TOKENS) return undefined;
  const key = `big:${input.session_id}`;
  if (state.has(key)) return undefined;
  state.set(key, true);
  return (
    `大输出：这条 Bash 的单次输出约 ${k(tokens)}（阈值 ${k(BIG_OUTPUT_TOKENS)}），整段都进了上下文。` +
    '之后的命令把输出写进文件、再局部看：`<命令> > /tmp/xxx.log 2>&1`，然后 `tail -n 50 /tmp/xxx.log` 或 `grep -n 关键词 /tmp/xxx.log` 取需要的几行（长任务放后台、输出落文件、分段查看）。' +
    '这次拿到的结果直接用着继续，不要原样重跑；本会话只提醒这一次。'
  );
}

// Stop 拦截的完成信号：照 src/main.ts 的 COMPLETE / NEEDS_DECISION / VERIFIED 三个常量写正则（hook 在沙箱里跑，不能 import src/，只看最后一条 assistant 消息的 text 块）。
// The completion signal for Stop blocks: a regex mirroring the COMPLETE / NEEDS_DECISION / VERIFIED constants in src/main.ts (the hook runs in the sandbox and can't import src/), checked against the last assistant message's text blocks only.
const COMPLETE_RE = /<promise>(COMPLETE|NEEDS_DECISION|VERIFIED)<\/promise>/;
// 同一会话最多拦几次：拦满就放行，别把会话锁死在收尾上（真取回了结果本来就放行，这个上限只防模型绕不出去的循环）。
// How often one session may be blocked: after the cap, allow the stop instead of locking the session in wrap-up (a real retrieval allows it anyway; the cap only guards a loop the model can't escape).
const STOP_BLOCK_MAX = 2;
// 取回或了结后台任务的工具：调用时 input 里带后台任务 id，就算把那个任务取回了（TaskStop / KillShell 停掉任务也算了结）。
// Tools that retrieve or settle a background task: a call whose input carries the task id counts as retrieving it (stopping it via TaskStop / KillShell settles it too).
const RETRIEVE_TOOLS = new Set(['BashOutput', 'TaskOutput', 'KillShell', 'TaskStop']);
// 后台任务 id：bash_1 / b8x2k3 这类 shell id / agent id，认三种写法：JSON 键（"bash_id":"bash_1"）、带前缀的说明文字（Shell ID: bash_1）、Claude Code 现行启动结果里不带前缀的「with ID: b8x2k3」；只用 matchAll，不与 .test 共用（/g 的 lastIndex 会串）。取到的 id 末尾的句点等标点在 taskRefs 里去掉（「with ID: b8x2k3. Output…」）。
// The background task id: a shell / agent id such as bash_1 / b8x2k3, in three forms: JSON key ("bash_id":"bash_1"), prefixed prose (Shell ID: bash_1), and the unprefixed "with ID: b8x2k3" of Claude Code's current start result; matchAll only, never shared with .test (the /g lastIndex would leak). Trailing periods and similar punctuation on a captured id are stripped in taskRefs ("with ID: b8x2k3. Output…").
const TASK_ID_RE = /\b(?:(?:bash|shell|agent|task)[\s_-]*id\b["'>\s:=]*|with ID:\s*)([A-Za-z0-9][A-Za-z0-9_.-]*)/gi;
// 输出文件路径：先认「Output is being written to: <绝对路径>」后面的路径（Claude Code 现行启动结果，后缀是 .output）；认不出再退回只认以 .log / .out / .output / .txt / .jsonl 结尾的绝对路径——宁可少认（还有 task-notification 兜底），也不把结果文本里别的路径当输出文件，否则几乎任何后续 Bash 都算「已取回」，检查形同虚设。
// The output file path: first the path after "Output is being written to: <absolute path>" (Claude Code's current start result, with an .output suffix); failing that, only absolute paths ending in .log / .out / .output / .txt / .jsonl — prefer under-matching (the task-notification fallback covers it) to taking some other path in the result text as the output file, which would let almost any later Bash count as retrieved and hollow the check out.
const OUT_WRITTEN_RE = /\bwritten to:\s*(\/[^\s"'`（）()]{2,})/i;
const OUT_FILE_RE = /(?:^|["'\s（(])(\/[^\s"'`（）()]{2,}\.(?:log|out|output|txt|jsonl?))(?=$|[\s"'）)。.,;])/;
// Stop 拦截的 reason：叫模型前台等结果再收尾；等的方式与 implement 提示词一致（单次等待不超过 4 分钟，别一条命令挂到任务结束——会话 10 分钟没输出会被编排脚本杀掉）。末尾的标记给后续子议题在会话 JSONL 里数拦截次数用。
// The Stop block reason: wait for the result in the foreground before wrapping up; the wait style matches the implement prompt (each wait at most 4 minutes, never one command hanging until the task ends — the orchestration kills a session silent for 10 minutes). The trailing marker lets later tickets count blocks in the session JSONL.
const STOP_REASON =
  '后台任务：流水线会话一轮就结束，收不到后台通知：现在就前台等结果（读输出文件 / 等任务完成；单次等待不超过 4 分钟，分段查看），再按结果收尾并输出完成信号（sandcastle:stop-blocked）';

/**
 * 会话记录末尾最后一条 assistant 消息的 text 块拼成的文本；没有 assistant 消息或没有 text 块返回空串。行解析失败跳过、继续往前找。
 * Text joined from the last assistant message's text blocks at the end of the transcript; an empty string when there is no assistant message or no text blocks. Unparseable lines are skipped, scanning continues backwards.
 */
function lastAssistantText(tail) {
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"')) continue;
    let o;
    try {
      o = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (o?.type !== 'assistant' || !Array.isArray(o.message?.content)) continue;
    return o.message.content.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n');
  }
  return '';
}

/**
 * 从后台任务启动结果的文本里提取「已取回」的追认线索：后台任务 id（可以有多个写法，都记下）与输出文件路径；形状认不出就留空（之后任何一条 task-notification 都算取回）。
 * Extracts the retrieval clues from a background start's result text: the background task ids (every spelling found is kept) and the output file path; unrecognized shapes stay empty (any later task-notification then counts as retrieval).
 */
function taskRefs(text) {
  return {
    refs: [...text.matchAll(TASK_ID_RE)].map((m) => m[1].replace(/[.-]+$/, '')).filter(Boolean),
    out: (text.match(OUT_WRITTEN_RE)?.[1] ?? text.match(OUT_FILE_RE)?.[1])?.replace(/[.,;。]+$/, '') ?? null,
  };
}

// tool_result 的正文：content 是字符串就用它，是块数组就把 text 块拼起来。
// A tool_result's text: the content string as-is, or the text blocks joined when it is an array of blocks.
function toolResultText(block) {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) return block.content.map((c) => String(c?.text ?? '')).join('\n');
  return '';
}

// input 里全部字符串值（嵌套展平）：BashOutput / TaskOutput 的 input 键名随版本变（bash_id / task_id…），按值比对才认得出来。
// Every string value inside input (flattened): the input key names of BashOutput / TaskOutput vary across versions (bash_id / task_id…), so match by value.
function inputStrings(v) {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(inputStrings);
  if (v && typeof v === 'object') return Object.values(v).flatMap(inputStrings);
  return [];
}

/**
 * 会话记录末尾有没有启动了却没取回结果的后台任务（run_in_background 的 Bash / Agent）。按出现顺序扫一遍：
 * tool_use 记启动、从对应 tool_result（tool_use_id 相同）提取追认线索；之后的 task-notification（user 文本或 attachment 通知，没提取到 id 时任何一条都算）、
 * 带该 id 的 BashOutput / TaskOutput / KillShell / TaskStop、input 带该 id 或输出文件的 Monitor、读或 grep 输出文件路径都算已取回。任何一行解析失败跳过该行（认不出的形状宁可放行）。
 * Whether the transcript tail holds a background task (Bash / Agent with run_in_background) started but never retrieved. One pass in order of appearance:
 * tool_use records a start and its tool_result (same tool_use_id) yields the retrieval clues; afterwards a task-notification (user text or an attachment notice; any one counts when no id was extracted),
 * a BashOutput / TaskOutput / KillShell / TaskStop carrying that id, a Monitor whose input carries the id or output file, or reading / grepping the output file all count as retrieved. Any line that fails to parse is skipped (an unrecognized shape prefers allowing the stop).
 */
function hasUnretrievedBackground(tail) {
  const tasks = [];
  // 一条 task-notification 文本：提到某任务的 id 或输出文件就算取回；没取到 id 的任务，任何一条通知都算取回。
  // One task-notification text: mentioning a task's id or output file retrieves it; a task with no extracted id is retrieved by any notification.
  const notify = (text) => {
    for (const t of tasks) {
      if (t.done) continue;
      if (t.refs.length === 0 || t.refs.some((r) => text.includes(r)) || (t.out && text.includes(t.out))) t.done = true;
    }
  };
  for (const line of tail.split('\n')) {
    if (!line.includes('"message"') && !line.includes('"attachment"')) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // 解析失败就跳过该行 / Skip the line when parsing fails
    }
    const role = o?.type;
    if (role === 'attachment') {
      // Claude Code 现行的完成通知多记成 attachment（queued_command 的 prompt 带 <task-notification>）；取 prompt 与 content 里的字符串，认不出结构就跳过。
      // Claude Code now mostly records completion notices as attachments (a queued_command whose prompt carries <task-notification>); take the strings in prompt and content, skipping unrecognized shapes.
      const a = o.attachment;
      if (!a || typeof a !== 'object') continue;
      const text = [...inputStrings(a.prompt), ...inputStrings(a.content)].join('\n');
      if (text.includes('<task-notification>')) notify(text);
      continue;
    }
    if (role !== 'assistant' && role !== 'user') continue;
    const content = o.message?.content;
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: typeof content === 'string' ? content : '' }];
    for (const block of blocks) {
      if (block?.type === 'tool_use') {
        const { name, input, id } = block;
        if ((name === 'Bash' || name === 'Agent' || name === 'Task') && input?.run_in_background === true) {
          tasks.push({ useId: id, refs: [], out: null, done: false });
        } else {
          const values = inputStrings(input);
          for (const t of tasks) {
            if (t.done) continue;
            if (RETRIEVE_TOOLS.has(name) && values.some((v) => t.refs.includes(v))) t.done = true;
            // Monitor 的 input 形状不定（task_id / 命令里的 tail 等）：任一字符串值里含该任务 id 或输出文件路径就算已取回，宁可多认。
            // Monitor's input shape varies (a task_id, a tail inside a command…): any string value containing the task id or output file counts as retrieved, preferring to over-match.
            else if (name === 'Monitor' && values.some((v) => t.refs.some((r) => v.includes(r)) || (t.out && v.includes(t.out)))) t.done = true;
            else if (name === 'Read' && t.out && String(input?.file_path ?? '').includes(t.out)) t.done = true;
            else if (name === 'Bash' && t.out && String(input?.command ?? '').includes(t.out)) t.done = true;
          }
        }
      } else if (block?.type === 'tool_result' && role === 'user') {
        const t = tasks.find((x) => x.useId === block.tool_use_id);
        if (t && !t.done) Object.assign(t, taskRefs(toolResultText(block)));
      } else if (role === 'user' && block?.type === 'text' && String(block.text ?? '').includes('<task-notification>')) {
        notify(String(block.text));
      }
    }
  }
  return tasks.some((t) => !t.done);
}

/**
 * Stop 事件的拦截原因；放行返回 undefined。会话要结束时，最后一条 assistant 文本没有完成信号、而本会话还有没取回结果的后台任务才拦，判不准一律放行
 * （无 SANDCASTLE_PROFILE、子代理、非 implement / verify 阶段、stop_hook_active、到硬线、transcript 读不到）；state 记每个会话已被拦的次数（键 stop:<session_id>），只在真拦下时递增。
 * Block reason for the Stop event, or undefined when allowed. Blocks only when the session is ending with no completion signal in the last assistant text while a background task's result was never retrieved; anything undecidable allows the stop
 * (no SANDCASTLE_PROFILE, a subagent, a phase other than implement / verify, stop_hook_active, the hard line, an unreadable transcript); state records how often each session was blocked (key stop:<session_id>) and only advances on an actual block.
 */
export function checkStop(input, env, state) {
  if (!env.SANDCASTLE_PROFILE || input.agent_id) return undefined; // 子代理的上下文另算，与预算提醒同条件 / a subagent's context is counted separately, same conditions as the budget reminder
  const phase = env.SANDCASTLE_PHASE ?? '';
  // review / prep 等阶段的完成信号不是这三个 promise，不能拿它们误拦 / other phases such as review / prep complete with different signals, so never block them on these promises
  if (phase && phase !== 'implement' && phase !== 'verify') return undefined;
  if (input.stop_hook_active) return undefined; // 放行由 hook 链自己的开关兜底 / the hook chain's own guard takes over
  const key = `stop:${input.session_id}`;
  if ((state.get(key) ?? 0) >= STOP_BLOCK_MAX) return undefined;
  const tail = readTail(input.transcript_path);
  if (!tail) return undefined; // transcript 读不到判不了后台任务，放行 / an unreadable transcript hides the background tasks, allow the stop
  if (lastContext(input.transcript_path) >= budgetFrom(env).hard) return undefined; // 到硬线由预算提醒接管 / the budget reminder takes over at the hard line
  if (COMPLETE_RE.test(lastAssistantText(tail))) return undefined;
  if (!hasUnretrievedBackground(tail)) return undefined;
  state.set(key, (state.get(key) ?? 0) + 1);
  return STOP_REASON;
}

const STATE_FILE = '/tmp/sandcastle-context-hook.json';
// 状态路径可被环境变量覆盖（仅供测试隔离），默认值不变。
// The state path can be overridden via an environment variable (for test isolation only); the default is unchanged.
const stateFile = process.env.SANDCASTLE_CONTEXT_STATE || STATE_FILE;
// 键超过 7 天没更新就在写盘时裁掉（写死，与 #771 决定 1A 同理不加配置项）。
// Keys not updated for over 7 days are pruned when writing (hard-coded; as with #771 decision 1A, no config option).
const STATE_TTL_MS = 7 * 24 * 3600 * 1000;
// load 时的快照（key → { v, t }）挂在 state 这个 Map 的私有 Symbol 上，saveState 靠它区分「沿用原 t」和「刷新为 now」；三个 check 纯函数只看键值，不知道这个属性。
// The snapshot at load time (key → { v, t }) hangs off the state Map under a private Symbol; saveState uses it to tell "keep the original t" from "refresh to now". The three check functions only see key/value pairs and never touch it.
const LOADED = Symbol('stateTimes');

/**
 * 把状态文件读进 Map（键 → 值），load 时的 { v, t } 快照挂在 LOADED 上；坏 JSON、null、数组都返回空 Map，不抛错。旧格式裸值（不是 { v, t } 形状）t 记 0，下次写盘按过期裁掉。
 * Reads the state file into a Map (key → value), with the { v, t } snapshot at load time on LOADED; broken JSON, null and arrays all yield an empty Map without throwing. Old-format bare values (not shaped { v, t }) get t = 0 and are pruned as expired on the next write.
 */
function loadState() {
  const state = new Map();
  const meta = new Map();
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, entry] of Object.entries(raw)) {
        if (entry && typeof entry === 'object' && 'v' in entry) {
          state.set(key, entry.v);
          meta.set(key, { v: entry.v, t: typeof entry.t === 'number' ? entry.t : 0 });
        } else {
          state.set(key, entry);
          meta.set(key, { v: entry, t: 0 });
        }
      }
    }
  } catch {
    // 读不到或读坏状态文件只丢提醒记忆（多提醒几次、子代理可能多看一张图），不影响退出码。
    // An unreadable or broken state file only loses reminder memory (a few extra reminders, maybe one more image for a subagent), not the exit code.
  }
  state[LOADED] = meta;
  return state;
}

/**
 * 把 state 写回状态文件，格式 { key: { v, t } }：值与 load 时相同的键沿用原 t，新键或值变了的键 t = now；超过 7 天没更新的键删掉再写盘，本次调用刚写的键一定保留。
 * Writes state back to the state file as { key: { v, t } }: keys whose value matches load time keep the original t, new keys or changed values get t = now; keys not updated for over 7 days are dropped before writing, and keys written by this call are always kept.
 */
function saveState(state, now = Date.now()) {
  const meta = state[LOADED] ?? new Map();
  const out = {};
  for (const [key, v] of state) {
    const old = meta.get(key);
    const t = old && old.v === v ? old.t : now;
    if (now - t <= STATE_TTL_MS) out[key] = { v, t };
  }
  try {
    writeFileSync(stateFile, JSON.stringify(out));
  } catch {
    // 记不下只会多提醒几次、子代理可能多看一张图 / Failing to save only means a few extra reminders and maybe one more image for the subagent
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // stdin 不是合法 JSON（含空串）、或解析出来不是对象（null / 数字 / 数组）时安静退出 0、什么都不输出：hook 的输出只该在真有提醒时出现。
  // Quietly exit 0 with no output at all when stdin is not valid JSON (an empty string included) or does not parse to an object (null / number / array): the hook should only output when it actually has a reminder.
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.exit(0);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) process.exit(0);
  if (input.hook_event_name === 'PreToolUse') {
    const state = loadState();
    const reason = checkRead(input, process.env, state);
    saveState(state);
    if (reason) {
      console.error(reason);
      process.exit(2);
    }
  } else if (input.hook_event_name === 'PostToolUse') {
    const state = loadState();
    // 预算提醒和大输出提醒都跑，两段 reason 用空行拼成一条；任一触发才落 state（大输出每会话只提醒一次靠 state）。
    // Run both the budget and the big-output reminder and join the two reasons with a blank line; save state only when either fires (the once-per-session big-output memory lives in state).
    const reasons = [checkBudget(input, process.env, state), checkBigOutput(input, process.env, state)].filter((r) => r);
    if (reasons.length > 0) {
      saveState(state);
      console.log(JSON.stringify({ decision: 'block', reason: reasons.join('\n\n') }));
    }
  } else if (input.hook_event_name === 'Stop') {
    // 该拦时输出一条 decision: block；放行时什么都不输出、也不落 state（拦截次数只在真拦下时递增）。
    // Output one decision: block when it should; otherwise print nothing and write no state (the block counter only advances on an actual block).
    const state = loadState();
    const reason = checkStop(input, process.env, state);
    if (reason) {
      saveState(state);
      console.log(JSON.stringify({ decision: 'block', reason }));
    }
  }
}
