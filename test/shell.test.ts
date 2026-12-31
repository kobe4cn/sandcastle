// stdinEnv（S05d2，#254）：凭据值不进命令行的 env 注入——前缀只有 read / export 和键名，值全部在 stdin 里。
// trySh / sh 的输出上限（#1400）：默认还是 Node 的 1 MiB，只有传了 maxBuffer 才放宽。
import { describe, expect, it } from "vitest";
import { gateCredentialCommand, gatedShellCommand, sh, stdinEnv, trySh } from "../src/shell.ts";

// trySh / sh 的输出上限（#1400）：不传 maxBuffer 的调用行为不变；Node 里显式传 undefined 或 0 是「不限」，所以这两种都按没传处理。
// The output cap of trySh / sh (#1400): calls passing no maxBuffer behave as before; in Node an explicit undefined or 0 means
// "unlimited", so both are treated as not passed.
describe("trySh / sh 的输出上限", () => {
  const MB = 1024 * 1024;
  /** 往 stdout 写 2 MiB 的命令。 / A command that writes 2 MiB to stdout. */
  const big = ["-e", "process.stdout.write('x'.repeat(2 * 1024 * 1024))"];

  it("不传 maxBuffer：超过 1 MiB 的输出照旧失败，out 带 ENOBUFS", () => {
    const r = trySh("node", big);
    expect(r.ok).toBe(false);
    expect(r.out).toContain("ENOBUFS");
  });

  it("显式传 undefined 或 0 都按没传处理：上限还是 1 MiB", () => {
    for (const v of [undefined, 0]) expect(trySh("node", big, undefined, v).ok).toBe(false);
  });

  it("传 64 MiB：2 MiB 的输出原样读回；超时照旧由第 3 个参数管", () => {
    expect(trySh("node", big, undefined, 64 * MB)).toEqual({ ok: true, out: "x".repeat(2 * MB) });
    const slow = trySh("node", ["-e", "setTimeout(() => process.stdout.write('x'), 10_000)"], 200, 64 * MB);
    expect(slow.ok).toBe(false);
    expect(slow.out).toContain("命令超时");
  });

  it("sh：第 4 个参数还是 env，第 5 个才是 maxBuffer", () => {
    const out = sh("node", ["-e", "process.stdout.write((process.env.SANDPIPE_SHELL_TEST ?? 'none') + 'y'.repeat(2 * 1024 * 1024))"], undefined, { ...process.env, SANDPIPE_SHELL_TEST: "env" }, 64 * MB);
    expect(out).toBe(`env${"y".repeat(2 * MB)}`);
  });
});

describe("stdinEnv", () => {
  it("前缀里只有 read / export 和键名，不出现任何值", () => {
    const { prefix } = stdinEnv({ GH_TOKEN: "ghs_secret123", NPM_TOKEN: "npm_npmnpm" });
    expect(prefix).toBe(`IFS= read -r __s0; IFS= read -r __s1; export GH_TOKEN="$__s0" NPM_TOKEN="$__s1"; `);
    expect(prefix).not.toContain("ghs_secret123");
    expect(prefix).not.toContain("npm_npmnpm");
  });

  it("stdin 按键的顺序每行一个值，值原样进 stdin（引号、$ 不转义，与 agentFor 一致）", () => {
    expect(stdinEnv({ GH_TOKEN: "a", NPM_TOKEN: "b" }).stdin).toBe("a\nb\n");
    expect(stdinEnv({ K: `'q' "$x"` }).stdin).toBe(`'q' "$x"\n`);
  });

  it("空表返回空前缀和空 stdin", () => {
    expect(stdinEnv({})).toEqual({ prefix: "", stdin: "" });
  });
});

// gateCredentialCommand（S05d2，#254）：门槛命令的凭据头——只拿 gate 允许的键、值只在 stdin，其余受管键 env -u。
describe("gateCredentialCommand", () => {
  const universe = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "NPM_TOKEN"];
  const fresh = { ANTHROPIC_API_KEY: "key-secret", GH_TOKEN: "gh-secret", NPM_TOKEN: "npm-secret", SANDPIPE_NOTIFY_WEBHOOK: "https://hook-secret" };
  const exclude = ["SANDPIPE_NOTIFY_WEBHOOK"];

  it("允许且有值的键只在 stdin；不允许的受管键（含 plain 显式带的）是 -u K、值不在 head；非受管变量照旧 K='v'", () => {
    const plain = { CI: "1", DATABASE_URL: "postgres://x", ANTHROPIC_API_KEY: "plain-key-secret" };
    const r = gateCredentialCommand(plain, universe, ["NPM_TOKEN"], fresh, exclude);
    expect(r.stdin).toBe("npm-secret\n");
    expect(r.head).toBe(
      `IFS= read -r __s0; export NPM_TOKEN="$__s0"; exec 0</dev/null; exec env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u GH_TOKEN -u SANDPIPE_NOTIFY_WEBHOOK CI='1' DATABASE_URL='postgres://x'`,
    );
    for (const v of ["npm-secret", "key-secret", "plain-key-secret", "gh-secret", "hook-secret"]) expect(r.head).not.toContain(v);
  });

  it("plain 里有值的允许键用 plain 的值，盖掉 .env 的值", () => {
    const r = gateCredentialCommand({ GH_TOKEN: "plain-gh" }, universe, ["GH_TOKEN"], fresh, exclude);
    expect(r.stdin).toBe("plain-gh\n");
    expect(r.head).not.toContain("plain-gh");
    expect(r.head).toContain(`export GH_TOKEN="$__s0"; exec 0</dev/null; exec env -u ANTHROPIC_API_KEY `);
  });

  it("exclude 的键（通知 webhook）即使 plain 带了也不注入，总是 -u", () => {
    const r = gateCredentialCommand({ SANDPIPE_NOTIFY_WEBHOOK: "https://hook-secret" }, universe, ["SANDPIPE_NOTIFY_WEBHOOK"], fresh, exclude);
    expect(r.stdin).toBe("");
    expect(r.head).not.toContain("hook-secret");
    expect(r.head).toContain("-u SANDPIPE_NOTIFY_WEBHOOK");
  });

  it("空注入：stdin 为空，head 里没有 exec；允许但没有值的键也 -u", () => {
    const r = gateCredentialCommand({ CI: "1" }, universe, ["CLAUDE_CODE_OAUTH_TOKEN"], fresh, exclude);
    expect(r.stdin).toBe("");
    expect(r.head).not.toContain("exec");
    expect(r.head).toBe(`env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u GH_TOKEN -u NPM_TOKEN -u SANDPIPE_NOTIFY_WEBHOOK CI='1'`);
  });
});

// gatedShellCommand（S05d2，#254）：rebase 后 typecheck 这类自带重定向 / || / && 的命令，配了清单时整条包进 sh -c，
// 免得 exec 把 shell 换掉后 `|| { tail …; exit 1; }` 不执行、&& 后半段不跑，也让 env -u 覆盖整条命令。
describe("gatedShellCommand", () => {
  const universe = ["GH_TOKEN", "NPM_TOKEN"];
  const typecheck = `pnpm a && pnpm b > /tmp/rebase-typecheck.log 2>&1 || { tail -40 /tmp/rebase-typecheck.log; exit 1; }`;

  it("配了清单且有注入：形如 … exec env … sh -c '<原文>'，|| { tail 在被引起来的 sh -c 参数里，值不在命令行", () => {
    const cred = gateCredentialCommand({}, universe, ["NPM_TOKEN"], { NPM_TOKEN: "npm-secret" });
    const cmd = gatedShellCommand(cred, typecheck);
    expect(cmd).toBe(`IFS= read -r __s0; export NPM_TOKEN="$__s0"; exec 0</dev/null; exec env -u GH_TOKEN sh -c '${typecheck}'`);
    expect(cmd.indexOf("sh -c '")).toBeLessThan(cmd.indexOf("|| { tail"));
    expect(cmd.endsWith("exit 1; }'")).toBe(true);
    expect(cmd).not.toContain("npm-secret");
  });

  it("配了清单但没有可注入的键：env -u … sh -c '<原文>'，env -u 覆盖 && 之后的命令", () => {
    const cred = gateCredentialCommand({}, universe, [], {});
    expect(gatedShellCommand(cred, typecheck)).toBe(`env -u GH_TOKEN -u NPM_TOKEN sh -c '${typecheck}'`);
  });

  it("命令里的单引号被正确引起来", () => {
    const cred = gateCredentialCommand({}, universe, [], {});
    expect(gatedShellCommand(cred, `echo 'x'`)).toBe(`env -u GH_TOKEN -u NPM_TOKEN sh -c 'echo '\\''x'\\'''`);
  });

  it("不配清单（cred 为 undefined）：命令逐字不变", () => {
    expect(gatedShellCommand(undefined, typecheck)).toBe(typecheck);
  });
});
