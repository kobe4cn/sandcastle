// 门槛结果落盘：podman exec 返回 125 / 255 时读 worktree 下的结果文件，按真实退出码判通过 / 失败（#922 之一）。
// wrapGate（真的用 sh 跑）、parseGateResult、readGateResult（临时目录）、resolveGateExit（纯函数）和 gateResultLine（中英文案）。
// Gate result file: when podman exec returns 125 / 255, read the result file under the worktree and judge passed / failed by the real exit code (part of #922).
// wrapGate (actually run through sh), parseGateResult, readGateResult (temp directory), resolveGateExit (pure) and gateResultLine (copy in both languages).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gateResultLine } from "../src/gate-progress.ts";
import { GATE_RESULT_MAX_BYTES, gateResultRel, parseGateResult, readGateResult, resolveGateExit, wrapGate } from "../src/gate-result.ts";
import { shellQuote } from "../src/shell.ts";
import { setTermLanguage } from "../src/term.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "gate-result-"));
// 快速 sleep：readGateResult 的默认间隔 500ms 不进测试。 / A fast sleep: readGateResult's default 500ms stays out of the tests.
const noSleep = () => Promise.resolve();

describe("gateResultRel", () => {
  it("返回 .sandcastle/logs/ 下按票号加 nonce 命名的 POSIX 相对路径", () => {
    expect(gateResultRel("42", "abc123")).toBe(".sandcastle/logs/gate-result-42-abc123");
  });

  it("票号里的路径字符被替换成 -，不逃出 logs 目录", () => {
    expect(gateResultRel("../escape/x", "n")).toBe(".sandcastle/logs/gate-result-..-escape-x-n");
  });
});

describe("wrapGate", () => {
  const rel = ".sandcastle/logs/gate-result-42-abc";

  it("bare 以 0 退出：结果文件写 exit=0，整条命令退出码 0，目录不存在时先建", () => {
    const dir = tmp();
    const wrapped = wrapGate(`sh -c ${shellQuote("exit 0")} 2>&1`, rel, "abc");
    expect(execFileSync("sh", ["-c", wrapped], { cwd: dir }).toString()).toBe("");
    expect(readFileSync(join(dir, rel), "utf8")).toBe("sandpipe-gate abc exit=0\n");
  });

  it("bare 以 3 退出：结果文件写真实退出码 3，整条命令仍以 3 退出", () => {
    const dir = tmp();
    const wrapped = wrapGate(`sh -c ${shellQuote("exit 3")} 2>&1`, rel, "abc");
    try {
      execFileSync("sh", ["-c", wrapped], { cwd: dir });
      expect.unreachable("exit 3 should throw");
    } catch (e) {
      expect((e as { status: number }).status).toBe(3);
    }
    expect(readFileSync(join(dir, rel), "utf8")).toBe("sandpipe-gate abc exit=3\n");
  });

  it("bare 自带单引号（真实的 sh -c '<脚本>' 2>&1 形态）经嵌套转义照常工作", () => {
    const dir = tmp();
    const bare = `sh -c ${shellQuote("echo 'hi there' >/dev/null; exit 0")} 2>&1`;
    const wrapped = wrapGate(bare, rel, "abc");
    execFileSync("sh", ["-c", wrapped], { cwd: dir });
    expect(readFileSync(join(dir, rel), "utf8")).toBe("sandpipe-gate abc exit=0\n");
  });

  it("跑之前删掉旧结果文件：上次留下的旧 nonce 文件被本次结果覆盖，旧 nonce 解析不出", () => {
    const dir = tmp();
    mkdirSync(join(dir, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(dir, rel), "sandpipe-gate deadbeef exit=0\n");
    const wrapped = wrapGate(`sh -c ${shellQuote("exit 5")} 2>&1`, rel, "abc");
    try {
      execFileSync("sh", ["-c", wrapped], { cwd: dir });
      expect.unreachable("exit 5 should throw");
    } catch {
      // 退出码本身已在上一条用例验证。 / The exit code itself is already covered by the case above.
    }
    const text = readFileSync(join(dir, rel), "utf8");
    expect(parseGateResult(text, "abc")).toBe(5);
    expect(parseGateResult(text, "deadbeef")).toBeUndefined();
  });

  it("整条命令仍是单条 sh -c（接在 exec env … 凭据头后面不会被拆开）", () => {
    const wrapped = wrapGate(`sh -c ${shellQuote("exit 0")} 2>&1`, rel, "abc");
    expect(wrapped).toMatch(/^sh -c '.+'$/);
    expect(wrapped.includes("\n")).toBe(false);
  });
});

describe("parseGateResult", () => {
  it("合法一行（含结尾换行）：0 / 非 0 / 255", () => {
    expect(parseGateResult("sandpipe-gate abc exit=0\n", "abc")).toBe(0);
    expect(parseGateResult("sandpipe-gate abc exit=42\n", "abc")).toBe(42);
    expect(parseGateResult("sandpipe-gate abc exit=255\n", "abc")).toBe(255);
  });

  it("nonce 不符：undefined（变异验证：去掉 nonce 校验此用例变红）", () => {
    expect(parseGateResult("sandpipe-gate deadbeef exit=0\n", "abc")).toBeUndefined();
  });

  it("多行、夹带其他文字、缺结尾换行以外的额外空白都不要", () => {
    expect(parseGateResult("sandpipe-gate abc exit=0\nanother line\n", "abc")).toBeUndefined();
    expect(parseGateResult("prefix sandpipe-gate abc exit=0\n", "abc")).toBeUndefined();
    expect(parseGateResult("sandpipe-gate abc exit=0 extra\n", "abc")).toBeUndefined();
    expect(parseGateResult("sandpipe-gate abc exit=0\n\n", "abc")).toBeUndefined();
  });

  it("退出码越界或缺失：undefined", () => {
    expect(parseGateResult("sandpipe-gate abc exit=256\n", "abc")).toBeUndefined();
    expect(parseGateResult("sandpipe-gate abc exit=-1\n", "abc")).toBeUndefined();
    expect(parseGateResult("sandpipe-gate abc exit=\n", "abc")).toBeUndefined();
  });

  it("空串和无关内容：undefined", () => {
    expect(parseGateResult("", "abc")).toBeUndefined();
    expect(parseGateResult("FAILED test/a.test.ts\n", "abc")).toBeUndefined();
  });
});

describe("readGateResult", () => {
  const nonce = "abc123";
  const valid = "sandpipe-gate abc123 exit=2\n";

  it("读到合法文件返回退出码，读完删除文件", async () => {
    const dir = tmp();
    const path = join(dir, "result");
    writeFileSync(path, valid);
    expect(await readGateResult(path, nonce, noSleep)).toBe(2);
    expect(existsSync(path)).toBe(false);
  });

  it("缺失：undefined（重试一次后仍没有）", async () => {
    expect(await readGateResult(join(tmp(), "nope"), nonce, noSleep)).toBeUndefined();
  });

  it("第一次缺失、重试等待期间才写出来：读到（virtiofs 写入延迟）", async () => {
    const dir = tmp();
    const path = join(dir, "late");
    let waits = 0;
    const code = await readGateResult(path, nonce, async () => {
      waits++;
      writeFileSync(path, valid);
    });
    expect(waits).toBe(1);
    expect(code).toBe(2);
    expect(existsSync(path)).toBe(false);
  });

  it("nonce 不符：undefined，文件照删", async () => {
    const dir = tmp();
    const path = join(dir, "stale");
    writeFileSync(path, "sandpipe-gate deadbeef exit=0\n");
    expect(await readGateResult(path, nonce, noSleep)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  });

  it("符号链接：undefined，链接本体和目标都不动", async () => {
    const dir = tmp();
    const target = join(dir, "target");
    const path = join(dir, "link");
    writeFileSync(target, valid);
    symlinkSync(target, path);
    expect(await readGateResult(path, nonce, noSleep)).toBeUndefined();
    expect(existsSync(target)).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it("目录（非普通文件）：undefined", async () => {
    const dir = tmp();
    const path = join(dir, "dir");
    mkdirSync(path);
    expect(await readGateResult(path, nonce, noSleep)).toBeUndefined();
  });

  it(`超过 ${GATE_RESULT_MAX_BYTES} 字节：undefined`, async () => {
    const dir = tmp();
    const path = join(dir, "big");
    writeFileSync(path, `${valid}${"x".repeat(GATE_RESULT_MAX_BYTES)}`);
    expect(await readGateResult(path, nonce, noSleep)).toBeUndefined();
  });

  it("坏内容（大小合法但解析不过）：undefined", async () => {
    const dir = tmp();
    const path = join(dir, "junk");
    writeFileSync(path, "gate crashed\n");
    expect(await readGateResult(path, nonce, noSleep)).toBeUndefined();
  });
});

describe("resolveGateExit", () => {
  it("125 / 255 且 podman 后端：读到退出码就按它（0 通过 / 非 0 真失败）", async () => {
    await expect(resolveGateExit(125, true, async () => 0)).resolves.toBe(0);
    await expect(resolveGateExit(255, true, async () => 3)).resolves.toBe(3);
  });

  it("125 / 255 但读不到：infra，回到原有基础设施故障路径", async () => {
    await expect(resolveGateExit(125, true, async () => undefined)).resolves.toBe("infra");
    await expect(resolveGateExit(255, true, async () => undefined)).resolves.toBe("infra");
  });

  it("只认 125 / 255：其他退出码不读文件、直接 infra（变异验证：去掉这个判断此用例变红）", async () => {
    let read = false;
    const spy = async () => ((read = true), 0);
    await expect(resolveGateExit(1, true, spy)).resolves.toBe("infra");
    await expect(resolveGateExit(137, true, spy)).resolves.toBe("infra");
    await expect(resolveGateExit(143, true, spy)).resolves.toBe("infra");
    await expect(resolveGateExit(0, true, spy)).resolves.toBe("infra");
    expect(read).toBe(false);
  });

  it("自定义 sandbox（podmanBacked=false）完全不读文件", async () => {
    let read = false;
    await expect(resolveGateExit(125, false, async () => ((read = true), 0))).resolves.toBe("infra");
    expect(read).toBe(false);
  });

  it("没有宿主机路径（read 为 undefined）：125 / 255 也直接 infra", async () => {
    await expect(resolveGateExit(125, true, undefined)).resolves.toBe("infra");
    await expect(resolveGateExit(255, true, undefined)).resolves.toBe("infra");
  });
});

describe("gateResultLine（#922 之一）", () => {
  it("文件显示 0：按通过处理", () => {
    expect(gateResultLine("42", 125, 0)).toBe("  ⚠ #42 podman 退出码 125，但门槛结果文件显示通过，按通过处理");
  });

  it("文件显示非 0：按失败处理，写明退出码", () => {
    expect(gateResultLine("42", 255, 1)).toBe("  ⚠ #42 podman 退出码 255，但门槛结果文件显示失败（退出码 1），按失败处理");
  });

  it("英文", () => {
    try {
      setTermLanguage("en", {});
      expect(gateResultLine("42", 125, 0)).toBe("  ⚠ #42 podman exited with 125, but the gate result file shows passed; treating the gate as passed");
      expect(gateResultLine("42", 255, 1)).toBe("  ⚠ #42 podman exited with 255, but the gate result file shows failed (exit code 1); treating the gate as failed");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
