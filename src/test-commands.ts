// 测试命令的「安静写法」：只输出失败用例的参数（vitest --reporter=dot、jest --silent、pytest -q --tb=line、playwright test --reporter=line）。
// 成批测试的完整输出（每条用例一行、Playwright 的 step）是 implement 上下文峰值的一大块（#771）：
// onboard 生成 PROJECT.md 草稿时用 quietTestCommand 带上，doctor 用 noisyTestCommands 检查已写的「开发命令」一节并只告警（#771 决定 4：不进退出码）。
// Quiet forms for test commands: flags that print failures only (vitest --reporter=dot, jest --silent, pytest -q --tb=line, playwright test --reporter=line).
// Full batch-test output (one line per case, Playwright steps) is a big chunk of implement's context peak (#771):
// onboard adds it to the PROJECT.md draft via quietTestCommand, and doctor checks a written Commands section via noisyTestCommands, warning only (#771 decision 4: not part of the exit code).

/** 各 runner 的认法与安静参数：name 是按命令词认的 runner 名（见 hasRunnerWord），match 另给正则认法，flags 逐个补、present 命中某个词就跳过那一个。 / How each runner is recognized plus its quiet flags: name is matched against command words (see hasRunnerWord), match is a regex alternative, each flag is added unless present hits a word in it. */
const RUNNERS: { name?: string; match?: RegExp; flags: { flag: string; present: RegExp }[] }[] = [
  { name: "vitest", flags: [{ flag: "--reporter=dot", present: /^--reporter/ }] },
  { name: "jest", flags: [{ flag: "--silent", present: /^--silent/ }] },
  { name: "pytest", flags: [{ flag: "-q", present: /^-q$/ }, { flag: "--tb=line", present: /^--tb/ }] },
  // playwright 只认跑测试的调用（playwright test 子命令）：install / codegen 加 --reporter 是无效参数；script 名（test:playwright）认不出、原样不动。
  // playwright only matches the test invocation (the playwright test subcommand): --reporter is invalid for install / codegen; script names (test:playwright) go unrecognized.
  { match: /\bplaywright\s+test\b/, flags: [{ flag: "--reporter=line", present: /^--reporter/ }] },
];

/** 装包子命令：它后面（到 && ; | 为止）出现的 runner 词是包名，不是跑测试。 / Install subcommands: runner words after one (up to && ; |) are package names, not a test run. */
const INSTALL_WORDS = new Set(["install", "add", "i"]);
/** 命令分隔符：遇到就结束上一段的装包状态。 / Command separators: they end the previous segment's install state. */
const SEPARATORS = new Set(["&&", "||", ";", "|"]);

/**
 * 按空白切开的命令词认 runner：词等于 name、以 /name 结尾（node_modules/.bin/vitest、.venv/bin/pytest），
 * 或是 npm script 名里冒号隔开的一段（test:vitest）才算；vitest.config.ts、pytest.ini 这类文件名不算，
 * 同一段里跟在 install / add / i 后面的（pip install pytest、pnpm add -D vitest）也不算。
 * Recognize the runner by whitespace-split command words: a word equal to name, ending in /name (node_modules/.bin/vitest, .venv/bin/pytest),
 * or a colon-separated part of an npm script name (test:vitest) counts; file names like vitest.config.ts or pytest.ini don't,
 * nor does one following install / add / i in the same segment (pip install pytest, pnpm add -D vitest).
 */
function hasRunnerWord(words: string[], name: string): boolean {
  let installing = false;
  for (const w of words) {
    if (SEPARATORS.has(w)) installing = false;
    else if (INSTALL_WORDS.has(w)) installing = true;
    else if (!installing && (w === name || w.endsWith(`/${name}`) || w.split(":").includes(name))) return true;
  }
  return false;
}

/**
 * 给测试命令补安静写法；认不出 runner、或安静参数都在了就原样返回。
 * npm run 的 script 会把没跟 -- 的参数整个吞掉，先补 ` --` 再接（npm 会剥掉这个 --）；pnpm 不补：v7 起参数原样透传，
 * 再写 -- 反而原样进 vitest / jest，跟在 -- 后面的参数不被当成选项（vitest 4.1.12 实测 --reporter=dot 失效）。
 * Adds the quiet flags to a test command; returns it unchanged when the runner isn't recognized or the flags are all there.
 * npm run swallows args without --, so ` --` is inserted first (npm strips it); pnpm gets none: since v7 args are forwarded verbatim,
 * and an extra -- would reach vitest / jest literally, dropping the flag that follows it (verified on vitest 4.1.12: --reporter=dot stops applying).
 */
export function quietTestCommand(cmd: string): string {
  const words = cmd.trim().split(/\s+/);
  const runner = RUNNERS.find((r) => (r.name ? hasRunnerWord(words, r.name) : r.match!.test(cmd)));
  if (!runner) return cmd;
  const add = runner.flags.filter((f) => !words.some((w) => f.present.test(w))).map((f) => f.flag).join(" ");
  if (!add) return cmd;
  const sep = /^npm run\b/.test(cmd) && !words.includes("--") ? " -- " : " ";
  return `${words.join(" ")}${sep}${add}`;
}

/** 从节正文抽出反引号里的命令，返回认得出 runner 却缺安静参数的那些（按出现顺序去重）。 / Extract the backtick commands from a section body and return those with a recognized runner but missing quiet flags (deduped, in order). */
export function noisyTestCommands(section: string): string[] {
  const found = [...section.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
  return [...new Set(found.filter((cmd) => quietTestCommand(cmd) !== cmd))];
}
