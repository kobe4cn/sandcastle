// CLI 参数的规格表与统一校验（#1259、父议题 #1239 决定 2、ADR 0013）：每个子命令声明自己接受的 flag（是否带值）
// 和位置参数个数。cli.ts 在分派前调 validateArgs——未知参数 / 缺值打印中英文报错加该子命令的用法行、退出码 2，
// 不执行任何动作（不加载配置、不改文件、不调 agent）。只收紧拼错的参数，合法用法全部保持可用；`--help` / `-h`
// 不进规格（cli.ts 在校验之前已处理），不认识的子命令也不在这里拦（cli.ts 末尾分支保持原提示与退出码）。
// cli.ts 有顶层副作用、只能 spawn 测，所以规格表和校验都做成纯函数（test/cli-args.test.ts）。
// The CLI argument spec table and unified validation (#1259, decision 2 of parent #1239, ADR 0013): each subcommand
// declares the flags it accepts (whether they take a value) and how many positionals. cli.ts calls validateArgs
// before dispatch — unknown flags / missing values print a zh/en error with that subcommand's usage line and exit 2,
// running nothing (no config load, no file writes, no agent call). Only mistyped arguments are tightened; every
// legal usage keeps working. `--help` / `-h` aren't in the spec (cli.ts handles them before the check) and unknown
// subcommands aren't stopped here either (cli.ts's trailing branch keeps its message and exit code). cli.ts has
// top-level side effects and can only be spawn-tested, so the spec and the check are pure functions
// (test/cli-args.test.ts).
import { t } from "./term.ts";

/** 一条 flag 的规格：value:true 表示后面必须跟一个非 flag 的值（也认 `--flag=value`）。 / One flag's spec: value:true means a non-flag value must follow (`--flag=value` works too). */
export type FlagSpec = { value: boolean };

/** 一个子命令的参数规格。 / One subcommand's argument spec. */
export type CommandSpec = {
  flags: Record<string, FlagSpec>;
  /** 位置参数个数 [min, max]；clear <档案> 这类语义检查留给各命令模块。 / Positional count [min, max]; semantic checks like clear <profile> stay in the command modules. */
  positionals: [min: number, max: number];
  /** 用法行，中英各一（进报错文案，不带「用法：」前缀）。 / The usage line, zh and en (goes into error messages, without the 用法：/usage: prefix). */
  usage: { zh: string; en: string };
};

/**
 * 全部子命令的规格：名字集合与 cli.ts 的分派链一致（test/cli-args.test.ts 锁住；#1239 的 README 一致性测试也用）。
 * 规格「以各模块解析代码为准」核对过：run / todo 的 `--scope` 值由 scope.ts 的 scopeArg 读（`--scope=v` 认），
 * onboard 的 `--model` / `--lang`、preview 的 `--ttl`、ui 的 `--port` 由本文件的 flagValue 读，limits 的 `clear [<档案>]` 语义在 limits-cmd.ts、
 * runner 的二级子命令 `setup` 在 runner-setup.ts、projects 的二级子命令 add / remove / list 与 `--name` 值在 projects.ts、
 * preview 的 `--ttl` 值在校验层被当 flag 值消费（不进位置参数，
 * 已有的「30 被误当议题号」问题本议题不修）。
 * The spec for every subcommand: the name set matches cli.ts's dispatch chain (locked in test/cli-args.test.ts;
 * #1239's README consistency test uses the table too). Each row was checked against its module's parsing code:
 * run / todo read `--scope` via scope.ts's scopeArg (`--scope=v` recognized), onboard's `--model` / `--lang`, preview's
 * `--ttl` and ui's `--port` are read via this file's flagValue, limits's `clear [<profile>]` semantics live in limits-cmd.ts, runner's second-level
 * `setup` in runner-setup.ts, projects's second-level add / remove / list and its `--name` value in projects.ts, and preview's `--ttl` value is consumed here as a flag value (never a positional; the
 * pre-existing "30 mistaken for the issue number" problem is out of scope for this ticket).
 */
export const COMMANDS: Record<string, CommandSpec> = {
  run: { flags: { "--scope": { value: true } }, positionals: [0, 0], usage: { zh: "sandpipe run [--scope label:<标签名>|assignee:<登录名>]", en: "sandpipe run [--scope label:<name>|assignee:<login>]" } },
  todo: { flags: { "--scope": { value: true } }, positionals: [0, 0], usage: { zh: "sandpipe todo [--scope label:<标签名>|assignee:<登录名>]", en: "sandpipe todo [--scope label:<name>|assignee:<login>]" } },
  baseline: { flags: {}, positionals: [0, 0], usage: { zh: "sandpipe baseline", en: "sandpipe baseline" } },
  runs: { flags: {}, positionals: [0, 0], usage: { zh: "sandpipe runs", en: "sandpipe runs" } },
  update: { flags: {}, positionals: [0, 0], usage: { zh: "sandpipe update", en: "sandpipe update" } },
  skill: { flags: {}, positionals: [0, 0], usage: { zh: "sandpipe skill", en: "sandpipe skill" } },
  upgrade: { flags: {}, positionals: [0, 0], usage: { zh: "sandpipe upgrade", en: "sandpipe upgrade" } },
  onboard: { flags: { "--no-agent": { value: false }, "--questions-only": { value: false }, "--verbose": { value: false }, "--model": { value: true }, "--lang": { value: true } }, positionals: [0, 0], usage: { zh: "sandpipe onboard [--no-agent] [--model <名>] [--lang zh|en] [--questions-only] [--verbose]", en: "sandpipe onboard [--no-agent] [--model <name>] [--lang zh|en] [--questions-only] [--verbose]" } },
  doctor: { flags: { "--fix": { value: false }, "--notify-test": { value: false } }, positionals: [0, 0], usage: { zh: "sandpipe doctor [--fix] [--notify-test]", en: "sandpipe doctor [--fix] [--notify-test]" } },
  status: { flags: { "--json": { value: false } }, positionals: [0, 0], usage: { zh: "sandpipe status [--json]", en: "sandpipe status [--json]" } },
  gc: { flags: { "--dry-run": { value: false } }, positionals: [0, 0], usage: { zh: "sandpipe gc [--dry-run]", en: "sandpipe gc [--dry-run]" } },
  ui: { flags: { "--port": { value: true } }, positionals: [0, 0], usage: { zh: "sandpipe ui [--port <端口>]", en: "sandpipe ui [--port <port>]" } },
  inspect: { flags: {}, positionals: [1, 1], usage: { zh: "sandpipe inspect <交付 ID>", en: "sandpipe inspect <delivery id>" } },
  cancel: { flags: {}, positionals: [1, 1], usage: { zh: "sandpipe cancel <交付 ID>", en: "sandpipe cancel <delivery id>" } },
  retry: { flags: {}, positionals: [1, 1], usage: { zh: "sandpipe retry <交付 ID>", en: "sandpipe retry <delivery id>" } },
  resume: { flags: {}, positionals: [1, 1], usage: { zh: "sandpipe resume <交付 ID>", en: "sandpipe resume <delivery id>" } },
  report: { flags: {}, positionals: [0, 1], usage: { zh: "sandpipe report [<议题号>]", en: "sandpipe report [<issue>]" } },
  usage: { flags: {}, positionals: [0, 1], usage: { zh: "sandpipe usage [<议题号>]", en: "sandpipe usage [<issue>]" } },
  limits: { flags: {}, positionals: [0, 2], usage: { zh: "sandpipe limits [clear [<档案>]]", en: "sandpipe limits [clear [<profile>]]" } },
  projects: { flags: { "--name": { value: true } }, positionals: [1, 2], usage: { zh: "sandpipe projects add <路径> [--name <显示名>] | remove <路径> | list", en: "sandpipe projects add <path> [--name <display name>] | remove <path> | list" } },
  preview: { flags: { "--ttl": { value: true }, "--close": { value: false } }, positionals: [1, 1], usage: { zh: "sandpipe preview <议题号> [--ttl <分钟>] [--close]", en: "sandpipe preview <issue> [--ttl <minutes>] [--close]" } },
  notify: { flags: { "--test": { value: false } }, positionals: [0, 0], usage: { zh: "sandpipe notify --test", en: "sandpipe notify --test" } },
  runner: { flags: { "--yes": { value: false }, "--reregister": { value: false } }, positionals: [1, 1], usage: { zh: "sandpipe runner setup [--yes] [--reregister]", en: "sandpipe runner setup [--yes] [--reregister]" } },
  promote: { flags: {}, positionals: [1, 1], usage: { zh: "sandpipe promote <分支>", en: "sandpipe promote <branch>" } },
};

/**
 * 校验一个子命令的参数（#1259）：未知 flag（含把不带值的 flag 写成 `--flag=x`）、带值 flag 缺值（后面没参数、
 * 下一个以 `-` 开头，或 `--flag=` 空值）、位置参数少于 min（缺少值）或多于 max（不认识的参数）都返回
 * ok:false，message 已按终端语言组好（报错 + 用法行），调用方打印后退出码 2。子命令不在规格表里时返回
 * ok:true——cli.ts 的末尾分支按原样提示并退出码 1。
 * Validates one subcommand's arguments (#1259): an unknown flag (including a no-value flag written as `--flag=x`),
 * a value flag without its value (nothing follows, the next item starts with `-`, or an empty `--flag=`), fewer
 * positionals than min (missing value) or more than max (unknown argument) all return ok:false with a message
 * already composed in the terminal language (error + usage line); the caller prints it and exits 2. A subcommand
 * missing from the table returns ok:true — cli.ts's trailing branch prints its usual message and exits 1.
 */
export function validateArgs(cmd: string, rest: readonly string[]): { ok: true } | { ok: false; message: string } {
  // 只认自有属性：`constructor` / `__proto__` 这类原型上的名字要走 cli.ts 的「不认识的命令」，不能当规格读。
  // Own properties only: prototype names like `constructor` / `__proto__` must reach cli.ts's "unknown command", not be read as a spec.
  if (!Object.hasOwn(COMMANDS, cmd)) return { ok: true };
  const spec = COMMANDS[cmd]!;
  const usage = t(`（用法：${spec.usage.zh}）`, ` (usage: ${spec.usage.en})`);
  let positionals = 0;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("-")) {
      positionals++;
      if (positionals > spec.positionals[1]) return { ok: false, message: `${t("不认识的参数：", "Unknown argument: ")}${arg}${usage}` };
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const flag = spec.flags[name];
    if (!flag || (eq >= 0 && !flag.value)) return { ok: false, message: `${t("不认识的参数：", "Unknown argument: ")}${arg}${usage}` };
    if (!flag.value) continue;
    // `=` 写法要求非空值；空格分隔写法的下一个参数缺失或以 `-` 开头算缺值。值本身（可能以 # 或数字开头）不参与后续校验。
    // The `=` form demands a non-empty value; in the space-separated form a missing next item or one starting with
    // `-` counts as missing. The value itself (which may start with # or a digit) takes no further part in the checks.
    const next = eq >= 0 ? arg.slice(eq + 1) : rest[i + 1];
    if (eq >= 0 ? next === "" : next === undefined || next.startsWith("-"))
      return { ok: false, message: `${t("缺少值：", "Missing value: ")}${name} ${t("需要一个值", "needs a value")}${usage}` };
    if (eq < 0) i++;
  }
  const [min] = spec.positionals;
  if (positionals < min)
    return { ok: false, message: `${t("缺少值：", "Missing value: ")}${cmd} ${t(`还需要 ${min - positionals} 个位置参数`, `still needs ${min - positionals} positional argument(s)`)}${usage}` };
  return { ok: true };
}

/**
 * 读一个带值 flag（`--flag <值>` 或 `--flag=<值>`）：flag 没写返回 undefined；写了但值缺失（下一项不存在、
 * 以 `-` 开头，或 `--flag=` 空值）抛错（#1259）——不能拿到 undefined 当默认值用（`--model` 缺值原来得到
 * undefined，agent 的 `--model undefined` 或文件里的字面量都要等跑起来才炸）。onboard（`--model` / `--lang`）、
 * preview（`--ttl`）、ui（`--port`）共用这一份，校验层放行的等号写法各命令都真的读得到（#1259 评审）。
 * Reads a value flag (`--flag <value>` or `--flag=<value>`): undefined when the flag is absent; throws when present
 * but the value is missing (nothing follows, the next item starts with `-`, or an empty `--flag=`) (#1259) — it
 * must not yield undefined to be swapped for a default (a missing `--model` used to yield undefined, only blowing
 * up later as the agent's `--model undefined` or a literal in a file). onboard (`--model` / `--lang`), preview
 * (`--ttl`) and ui (`--port`) share this one copy, so the `=` form the validator lets through is actually read by
 * every command (#1259 review).
 */
export function flagValue(argv: readonly string[], flag: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq !== undefined) {
    const v = eq.slice(flag.length + 1);
    if (v === "") throw new Error(t(`${flag} 需要一个值`, `${flag} needs a value`));
    return v;
  }
  const i = argv.indexOf(flag);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("-")) throw new Error(t(`${flag} 需要一个值`, `${flag} needs a value`));
  return v;
}
