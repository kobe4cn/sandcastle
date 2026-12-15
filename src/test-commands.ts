// 测试命令的「安静写法」：只输出失败用例的参数（vitest --reporter=dot、jest --silent、pytest -q --tb=line、playwright test --reporter=line）。
// 成批测试的完整输出（每条用例一行、Playwright 的 step）是 implement 上下文峰值的一大块（#771）：
// onboard 生成 PROJECT.md 草稿时用 quietTestCommand 带上，doctor 用 noisyTestCommands 检查已写的「开发命令」一节并只告警（#771 决定 4：不进退出码）。
// Quiet forms for test commands: flags that print failures only (vitest --reporter=dot, jest --silent, pytest -q --tb=line, playwright test --reporter=line).
// Full batch-test output (one line per case, Playwright steps) is a big chunk of implement's context peak (#771):
// onboard adds it to the PROJECT.md draft via quietTestCommand, and doctor checks a written Commands section via noisyTestCommands, warning only (#771 decision 4: not part of the exit code).

/** 各 runner 的认法与安静参数：match 认命令里的 runner，flags 逐个补、present 命中某个词就跳过那一个。 / How each runner is recognized plus its quiet flags: match finds the runner in the command, each flag is added unless present hits a word in it. */
const RUNNERS: { match: RegExp; flags: { flag: string; present: RegExp }[] }[] = [
  { match: /\bvitest\b/, flags: [{ flag: "--reporter=dot", present: /^--reporter/ }] },
  { match: /\bjest\b/, flags: [{ flag: "--silent", present: /^--silent/ }] },
  { match: /\bpytest\b/, flags: [{ flag: "-q", present: /^-q$/ }, { flag: "--tb=line", present: /^--tb/ }] },
  // playwright 只认跑测试的调用（playwright test 子命令）：install / codegen 加 --reporter 是无效参数；script 名（test:playwright）认不出、原样不动。
  // playwright only matches the test invocation (the playwright test subcommand): --reporter is invalid for install / codegen; script names (test:playwright) go unrecognized.
  { match: /\bplaywright\s+test\b/, flags: [{ flag: "--reporter=line", present: /^--reporter/ }] },
];

/**
 * 给测试命令补安静写法；认不出 runner、或安静参数都在了就原样返回。
 * npm run 的 script 会把没跟 -- 的参数整个吞掉，先补 ` --` 再接（npm 会剥掉这个 --）；pnpm 不补：v7 起参数原样透传，
 * 再写 -- 反而原样进 vitest / jest，跟在 -- 后面的参数不被当成选项（vitest 4.1.12 实测 --reporter=dot 失效）。
 * Adds the quiet flags to a test command; returns it unchanged when the runner isn't recognized or the flags are all there.
 * npm run swallows args without --, so ` --` is inserted first (npm strips it); pnpm gets none: since v7 args are forwarded verbatim,
 * and an extra -- would reach vitest / jest literally, dropping the flag that follows it (verified on vitest 4.1.12: --reporter=dot stops applying).
 */
export function quietTestCommand(cmd: string): string {
  const runner = RUNNERS.find((r) => r.match.test(cmd));
  if (!runner) return cmd;
  const words = cmd.trim().split(/\s+/);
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
