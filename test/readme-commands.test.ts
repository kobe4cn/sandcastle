// README 命令表与 cli.ts 规格表的一致性（#1260、父议题 #1239 决定 3）：两份 README「命令」表里抄的子命令集合
// 必须和 src/cli-args.ts 的 COMMANDS 完全一致（`[run]` 折成 run、`--version` 行不算、onboard 两行去重），README
// 少抄一个子命令（比如漏了 notify --test）或多出一个规格里没有的都要变红；每个子命令命令格里出现的 flag 也必须
// 都在 COMMANDS[cmd].flags 里（只查 README ⊆ 规格这一个方向，说明列里引用的 podman / systemctl 参数不算）。
// e2e 再对 README 里的每个子命令 spawn 一遍 `sandpipe <cmd> --bogus-flag`：退出码 2、stderr 带 Unknown argument
// 和该命令的用法行，动作不执行——空目录里连配置都不加载、stdout 为空（#1259 的「不执行动作」按全量子命令验）。
// Consistency between the README command tables and cli.ts's spec table (#1260, decision 3 of parent #1239): the
// subcommand set in the two README copies' Commands table must match COMMANDS in src/cli-args.ts exactly (`[run]`
// folds to run, the `--version` row doesn't count, onboard's two rows dedupe) — a subcommand missing from the
// README (a dropped notify --test) or one the spec doesn't have turns the test red. Every flag appearing in a row's
// command cell must also be in COMMANDS[cmd].flags (only the README ⊆ spec direction is checked; podman / systemctl
// arguments quoted in the description don't count). The e2e half spawns `sandpipe <cmd> --bogus-flag` for every
// README subcommand: exit 2, stderr carries Unknown argument and that command's usage line, nothing runs — an empty
// directory never even loads the config and stdout stays empty (#1259's "nothing runs", checked across all commands).
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { COMMANDS } from "../src/cli-args.ts";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// 两份 README 各自的「命令」表位置：标题 + 表格（标题与表格之间隔一个空行）。
// Where each README keeps its Commands table: heading + table (one blank line between them).
const TABLES = [
  { file: "README.md", heading: "## Commands" },
  { file: "README.zh-CN.md", heading: "## 命令" },
] as const;

/** 「命令」表里以 | 开头的行：从标题往后跳过空行，取连续的表格行。 / Rows starting with | in the Commands table: skip blank lines after the heading, take the contiguous table lines. */
const tableRows = (md: string, heading: string): string[] => {
  const lines = md.split("\n");
  let i = lines.indexOf(heading);
  if (i < 0) throw new Error(`heading not found: ${heading}`);
  while (i < lines.length && !lines[i]!.startsWith("|")) i++;
  const rows: string[] = [];
  for (; i < lines.length && lines[i]!.startsWith("|"); i++) rows.push(lines[i]!);
  return rows;
};

/** 一行命令表解析出的子命令名：第一个反引号里的 `sandpipe …` 的第一个词（`[run]` 折成 run，`--version` 行不算）。
 *  一行的单元格不用 split("|") 拆——onboard 行里有转义的 `zh\|en`。 / The subcommand a table row names: the first word of the `sandpipe …` in the first backticks (`[run]` folds to run, the `--version` row doesn't count). Cells are never split on "|" — the onboard rows contain an escaped `zh\|en`. */
const rowCommand = (row: string): string | undefined => {
  const m = row.match(/`([^`]+)`/);
  if (!m || !m[1]!.startsWith("sandpipe")) return undefined;
  const spec = m[1]!.slice("sandpipe".length).trim();
  if (spec === "" || spec.startsWith("--version")) return undefined;
  const first = spec.split(/\s+/)[0]!;
  return first === "[run]" ? "run" : first;
};

describe("README 命令表与 cli.ts 规格表一致（#1260）", () => {
  for (const { file, heading } of TABLES) {
    const rows = tableRows(read(file), heading);

    it(`${file}：子命令集合与 COMMANDS 完全一致，任一边多、少都变红（验收标准 2）`, () => {
      const names = [...new Set(rows.map(rowCommand).filter((c): c is string => c !== undefined))].sort();
      expect(names).toEqual(Object.keys(COMMANDS).sort());
    });

    it(`${file}：命令格里出现的每个 flag 都在 COMMANDS[cmd].flags 里`, () => {
      for (const row of rows) {
        const cmd = rowCommand(row);
        if (cmd === undefined) continue;
        const spec = COMMANDS[cmd];
        expect(spec, `${cmd} 不在规格表里 / ${cmd} missing from COMMANDS`).toBeDefined();
        // flag 只从命令格（第一个反引号内容）抽：说明列里引用的 podman --security-opt、systemctl --user 等不是 CLI 的 flag。
        // Flags come only from the command cell (the first backtick span): podman --security-opt, systemctl --user and
        // friends quoted in the description are not CLI flags.
        const cell = row.match(/`([^`]+)`/)![1] ?? "";
        for (const flag of cell.match(/--[a-z][\w-]*/g) ?? [])
          expect(Object.hasOwn(spec!.flags, flag), `${cmd} 的 ${flag} 不在规格里 / ${flag} not in COMMANDS.${cmd}`).toBe(true);
      }
    });
  }
});

// e2e 用空临时目录：校验在分派前发生，任何动作（配置加载、文件写入）都不该发生。
// The e2e half uses an empty temp directory: validation happens before dispatch, so no action (config load, file
// write) may ever occur.
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "sandpipe-readme-cmds-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// cli.ts 有顶层副作用，只能 spawn 测（写法照 test/cli.test.ts 的 runCli：tsx --import + 空目录 + 只带 PATH/HOME）。
// cli.ts has top-level side effects and can only be spawn-tested (same shape as runCli in test/cli.test.ts:
// tsx --import + an empty directory + only PATH/HOME in the env).
const runCli = (args: string[]) =>
  spawnSync(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, CLI, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SANDPIPE_LANG: "en" },
  });

describe("README 子命令的参数校验 e2e（#1260）", () => {
  // 两份 README 子命令的并集（[run] 已折成 run，run 也由此显式在列表里——`sandpipe --bogus-flag` 不带 run 走
  // 「不认识的命令」分支退出码 1，验不到退出码 2）。`--help` / `-h` 在校验前就处理，不能当假参数。
  // The union of the two READMEs' subcommands ([run] already folded to run, so run is explicitly in the list —
  // `sandpipe --bogus-flag` without run takes the "unknown command" branch and exits 1, never reaching the exit-2
  // check). `--help` / `-h` are handled before validation and can't serve as the bogus flag.
  const cmds = [
    ...new Set(TABLES.flatMap(({ file, heading }) => tableRows(read(file), heading).map(rowCommand)).filter((c): c is string => c !== undefined)),
  ].sort();

  it.each(cmds)(
    "%s --bogus-flag：退出码 2、stderr 带 Unknown argument 与该命令用法，不执行动作（验收标准 3）",
    (cmd) => {
      const r = runCli([cmd, "--bogus-flag"]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("Unknown argument: --bogus-flag");
      expect(r.stderr).toContain(`(usage: ${COMMANDS[cmd]!.usage.en})`);
      expect(r.stderr).not.toContain("sandcastle.config.ts not found");
      expect(r.stdout).toBe("");
    },
    30_000,
  );
});
