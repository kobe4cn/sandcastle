// cli-args：子命令参数规格表与校验的纯函数用例（#1259）。cli.ts 有顶层副作用、只能 spawn 测（spawn 用例在
// test/cli.test.ts），合法 / 非法参数的全部判定锁在这里。
// cli-args: pure-function cases for the subcommand spec table and validation (#1259). cli.ts has top-level side
// effects and can only be spawn-tested (those cases live in test/cli.test.ts); every legal / illegal argument
// decision is locked here.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { COMMANDS, validateArgs } from "../src/cli-args.ts";
import { setTermLanguage } from "../src/term.ts";

beforeEach(() => setTermLanguage("zh", {}));

describe("COMMANDS", () => {
  it("子命令名集合与 cli.ts 分派链完全一致（#1239 的 README 一致性测试也要用这张表）", () => {
    const src = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    // help 与 --help / -h 同一条入口分支，和它们一样不进规格表。 / help shares the --help / -h entry branch and, like them, stays out of the spec.
    const dispatched = [...new Set([...src.matchAll(/cmd === "([a-z]+)"/g)].map((m) => m[1]!))].filter((c) => c !== "help");
    expect(Object.keys(COMMANDS).sort()).toEqual(dispatched.sort());
  });
});

describe("validateArgs：不在规格表里的子命令", () => {
  it.each(["constructor", "__proto__", "toString", "nope"])("%s 放行给 cli.ts 的「不认识的命令」分支，不抛错", (cmd) => {
    expect(validateArgs(cmd, ["--x"])).toEqual({ ok: true });
  });
});

describe("validateArgs：合法参数全部放行（#1259 验收标准 2）", () => {
  it.each([
    ["run", []],
    ["run", ["--scope", "label:x"]],
    ["run", ["--scope=assignee:@me,label:x"]],
    // --scope 的值可能以 # 或数字开头，别当 flag。 / A --scope value may start with # or a digit; never read it as a flag.
    ["run", ["--scope", "12"]],
    ["run", ["--scope", "#notes"]],
    ["todo", ["--scope", "assignee:@me"]],
    ["baseline", []],
    ["runs", []],
    ["update", []],
    ["skill", []],
    ["upgrade", []],
    ["onboard", []],
    ["onboard", ["--no-agent"]],
    ["onboard", ["--questions-only", "--verbose"]],
    ["onboard", ["--model", "sonnet", "--lang", "en"]],
    ["onboard", ["--model=opus"]],
    ["doctor", ["--fix", "--notify-test"]],
    ["status", ["--json"]],
    ["gc", ["--dry-run"]],
    ["ui", []],
    ["ui", ["--port", "8080"]],
    ["inspect", ["258-20990101000000"]],
    ["cancel", ["1"]],
    ["retry", ["1"]],
    ["resume", ["1"]],
    ["report", []],
    ["report", ["12"]],
    ["usage", []],
    ["usage", ["12"]],
    ["promote", ["sandbox/integration"]],
    ["limits", []],
    ["limits", ["clear"]],
    ["limits", ["clear", "glm"]],
    ["projects", ["list"]],
    ["projects", ["add", "/tmp/x"]],
    ["projects", ["add", "/tmp/x", "--name", "n"]],
    ["projects", ["add", "/tmp/x", "--name=n"]],
    ["projects", ["remove", "/tmp/x"]],
    ["preview", ["12"]],
    ["preview", ["12", "--ttl", "30", "--close"]],
    ["preview", ["12", "--ttl=45"]],
    ["notify", ["--test"]],
    ["runner", ["setup"]],
    ["runner", ["setup", "--yes", "--reregister"]],
  ])("%s %j", (cmd, rest) => {
    expect(validateArgs(cmd, rest)).toEqual({ ok: true });
  });

  it("不带 --test 的 notify 也放行（cli.ts 之后的用法提示与退出码保持原逻辑）", () => {
    expect(validateArgs("notify", [])).toEqual({ ok: true });
  });

  it("不认识的子命令不在这里拦（cli.ts 末尾分支保持原提示与退出码）", () => {
    expect(validateArgs("frobnicate", [])).toEqual({ ok: true });
    expect(validateArgs("--version", [])).toEqual({ ok: true });
  });
});

describe("validateArgs：未知参数 / 缺值报错（#1259 验收标准 1、2）", () => {
  it.each([
    ["run", ["--scop", "x"]],
    ["run", ["--scope"]],
    ["run", ["--scope", "--verbose"]],
    ["run", ["--scope="]],
    ["run", ["extra"]],
    ["onboard", ["--model"]],
    ["onboard", ["--model", "--lang", "en"]],
    ["onboard", ["--model="]],
    ["onboard", ["--lang"]],
    ["status", ["--bogus"]],
    ["status", ["extra"]],
    ["doctor", ["--fix=x"]],
    ["inspect", []],
    ["inspect", ["a", "b"]],
    ["cancel", []],
    ["retry", []],
    ["resume", []],
    ["report", ["a", "b"]],
    ["usage", ["1", "2"]],
    ["promote", []],
    ["limits", ["a", "b", "c"]],
    ["projects", []],
    ["projects", ["--name"]],
    ["preview", []],
    ["preview", ["--close"]],
    ["preview", ["12", "--ttl"]],
    ["preview", ["12", "13"]],
    ["ui", ["--port"]],
    ["ui", ["--port", "--json"]],
    ["notify", ["extra"]],
    ["runner", []],
    ["runner", ["setup", "--nope"]],
    ["runner", ["setup", "extra"]],
  ])("%s %j", (cmd, rest) => {
    const r = validateArgs(cmd, rest);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/不认识的参数|缺少值/);
  });

  it("未知参数的报错带参数名和该子命令的用法行", () => {
    const r = validateArgs("run", ["--scop", "x"]);
    expect(r).toEqual({
      ok: false,
      message: `不认识的参数：--scop（用法：sandpipe run [--scope label:<标签名>|assignee:<登录名>]）`,
    });
  });

  it("缺值的报错带 flag 名和用法行", () => {
    const r = validateArgs("onboard", ["--model"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toBe(`缺少值：--model 需要一个值（用法：sandpipe onboard [--no-agent] [--model <名>] [--lang zh|en] [--questions-only] [--verbose]）`);
  });

  it("位置参数不够的报错带用法行", () => {
    const r = validateArgs("inspect", []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toBe(`缺少值：inspect 还需要 1 个位置参数（用法：sandpipe inspect <交付 ID>）`);
  });

  it("英文报错（SANDPIPE_LANG=en 的写法照 test/models.test.ts）", () => {
    setTermLanguage("en", {});
    const unknown = validateArgs("status", ["--bogus"]);
    expect(unknown).toEqual({ ok: false, message: "Unknown argument: --bogus (usage: sandpipe status [--json])" });
    const missing = validateArgs("onboard", ["--model"]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toBe("Missing value: --model needs a value (usage: sandpipe onboard [--no-agent] [--model <name>] [--lang zh|en] [--questions-only] [--verbose])");
    const positional = validateArgs("preview", []);
    expect(positional.ok).toBe(false);
    if (!positional.ok) expect(positional.message).toBe("Missing value: preview still needs 1 positional argument(s) (usage: sandpipe preview <issue> [--ttl <minutes>] [--close])");
    setTermLanguage("zh", {});
  });
});
