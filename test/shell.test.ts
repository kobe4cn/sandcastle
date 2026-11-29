// stdinEnv（S05d2，#254）：凭据值不进命令行的 env 注入——前缀只有 read / export 和键名，值全部在 stdin 里。
import { describe, expect, it } from "vitest";
import { stdinEnv } from "../src/shell.ts";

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
