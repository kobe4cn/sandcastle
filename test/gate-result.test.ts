// 门槛结果落盘：podman exec 返回 125 / 255 时读 worktree 下的结果文件，按真实退出码判通过 / 失败（#922 之一）。
// wrapGate（真的用 sh 跑）、parseGateResult、readGateResult（临时目录）、resolveGateExit（纯函数）、
// reviseGateExit / unverifiedHold / strictGatePass（#928 打回：main.ts 三处接线对应的判定，锁进纯函数）和 gateResultLine（中英文案）。
// Gate result file: when podman exec returns 125 / 255, read the result file under the worktree and judge passed / failed by the real exit code (part of #922).
// wrapGate (actually run through sh), parseGateResult, readGateResult (temp directory), resolveGateExit (pure),
// reviseGateExit / unverifiedHold / strictGatePass (the decisions behind main.ts's three wiring spots per the #928 review round, locked as pure functions) and gateResultLine (copy in both languages).

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { gateResultLine } from "../src/gate-progress.ts";
import { GATE_RESULT_MAX_BYTES, gateResultRel, parseGateResult, readGateResult, resolveGateExit, reviseGateExit, strictGatePass, unverifiedHold, wrapGate } from "../src/gate-result.ts";
import { GateInfraError } from "../src/lifecycle.ts";
import { messages } from "../src/i18n.ts";
import { shellQuote } from "../src/shell.ts";
import { setTermLanguage } from "../src/term.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "gate-result-"));
// 快速 sleep：readGateResult 的默认间隔 500ms 不进测试。 / A fast sleep: readGateResult's default 500ms stays out of the tests.
const noSleep = () => Promise.resolve();

describe("gateResultRel", () => {
  it("返回 .sandcastle/logs/ 下按议题号加 nonce 命名的 POSIX 相对路径", () => {
    expect(gateResultRel("42", "abc123")).toBe(".sandcastle/logs/gate-result-42-abc123");
  });

  it("议题号里的路径字符被替换成 -，不逃出 logs 目录", () => {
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

  it("包装后的命令里有跑前删旧结果文件这一步（变异验证：去掉 rm -f 此用例变红）", () => {
    const wrapped = wrapGate(`sh -c ${shellQuote("exit 0")} 2>&1`, rel, "abc");
    expect(wrapped).toContain("rm -f ");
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

  it(`内容合法但超过 ${GATE_RESULT_MAX_BYTES} 字节：仍按大小拒掉（变异验证：去掉 st.size 判断此用例变红）`, async () => {
    const dir = tmp();
    const path = join(dir, "big-valid");
    // 内容本身解析得通（长 nonce），只有大小超限：这条用例只锁大小检查，坏内容由上一条和 parseGateResult 锁。
    // The content parses on its own (a long nonce); only the size is over the cap: this case locks the size check alone, bad content is locked by the case above and parseGateResult.
    const longNonce = "a".repeat(300);
    writeFileSync(path, `sandpipe-gate ${longNonce} exit=0\n`);
    expect(await readGateResult(path, longNonce, noSleep)).toBeUndefined();
  });

  it("坏内容（大小合法但解析不过）：undefined", async () => {
    const dir = tmp();
    const path = join(dir, "junk");
    writeFileSync(path, "gate crashed\n");
    expect(await readGateResult(path, nonce, noSleep)).toBeUndefined();
  });
});

describe("resolveGateExit", () => {
  it("125 / 255 且 podman 后端：读到非 0 按真失败；读到 0 是通过但带 unverifiedPass（不自动合并）", async () => {
    await expect(resolveGateExit(125, true, async () => 0)).resolves.toEqual({ exitCode: 0, unverifiedPass: true });
    await expect(resolveGateExit(255, true, async () => 3)).resolves.toEqual({ exitCode: 3, unverifiedPass: false });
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

describe("结果文件可被门槛派生的后台进程伪造（#928 评审意见 1）", () => {
  // 下面的用例要轮询等伪造结果最多 5 秒，会顶到 vitest 默认 5 秒用例超时，显式放宽到 15 秒（写法同 test/comments.test.ts）。
  // The test below polls up to 5s for the forged result, which can hit vitest's default 5s test timeout, so relax it to 15s (same as test/comments.test.ts).
  it("后台进程在包装层退出后循环覆盖成 exit=0、门槛 exit 255：不会被判成可以自动合并的通过（变异验证：unverifiedPass 恒 false 时变红）", async () => {
    const dir = tmp();
    const rel = gateResultRel("42", "abc");
    const pidFile = join(dir, "forger.pid");
    // 评审给的复现：门槛里起一个后台循环，不停把伪造的 exit=0 原子改名进结果文件，然后 exit 255。
    // The reviewer's repro: the gate starts a background loop that keeps renaming a forged exit=0 into the result file, then exits 255.
    const forge = `(while :; do printf 'sandpipe-gate abc exit=0\\n' > ${rel}.f && mv ${rel}.f ${rel}; done) >/dev/null 2>&1 & echo $! > ${shellQuote(pidFile)}; sleep 0.05; exit 255`;
    const wrapped = wrapGate(`sh -c ${shellQuote(forge)} 2>&1`, rel, "abc");
    try {
      const r = spawnSync("sh", ["-c", wrapped], { cwd: dir, stdio: "ignore" });
      expect(r.status).toBe(255);
      // 包装层早已写完真实的 255 并退出，后台进程仍在覆盖：轮询直到读到伪造的 0（固定等 50ms 在 CI 慢时会抢在后台循环前读到真实的 255，#1000）。
      // The wrapper already wrote the real 255 and exited, yet the background loop keeps overwriting: poll until the forged 0 shows up (a fixed 50ms wait can beat the loop on slow CI and read the real 255, #1000).
      await vi.waitFor(() => expect(readFileSync(join(dir, rel), "utf8")).toBe("sandpipe-gate abc exit=0\n"), { timeout: 5_000, interval: 10 });
      const res = await resolveGateExit(255, true, () => readGateResult(join(dir, rel), "abc", () => new Promise((resolve) => setTimeout(resolve, 20))));
      // 伪造成功读到 0 时必须带 unverifiedPass，调用方据此不自动合并（读不到 / 读到非 0 本来就 fail-closed）。
      // A forged 0 must carry unverifiedPass so callers don't auto-merge (unreadable / non-zero is already fail-closed).
      expect(res).not.toEqual({ exitCode: 0, unverifiedPass: false });
      expect(res).toEqual({ exitCode: 0, unverifiedPass: true });
    } finally {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
      } catch {
        // 后台进程已经没了。 / The background process is already gone.
      }
    }
  }, 15_000);
});

describe("reviseGateExit（#928 打回：runGate 的改判判定锁进纯函数）", () => {
  it("读到 0：整个结果原样带回、exitCode 换成 0，并挂上 unverifiedPass（podmanCode 记 podman 原来的退出码）——变异验证：不挂标记此用例变红，伪造的 0 会变成普通通过", async () => {
    await expect(reviseGateExit({ exitCode: 255, stdout: "ok" }, true, async () => 0))
      .resolves.toEqual({ exitCode: 0, stdout: "ok", unverifiedPass: { podmanCode: 255 } });
    await expect(reviseGateExit({ exitCode: 125, stderr: "x" }, true, async () => 0))
      .resolves.toEqual({ exitCode: 0, stderr: "x", unverifiedPass: { podmanCode: 125 } });
  });

  it("读到非 0：真失败，结果原样带回、exitCode 换成文件里的值、无标记", async () => {
    await expect(reviseGateExit({ exitCode: 255, stdout: "boom" }, true, async () => 3))
      .resolves.toEqual({ exitCode: 3, stdout: "boom" });
  });

  it("读不到：infra，回到原有基础设施故障路径", async () => {
    await expect(reviseGateExit({ exitCode: 125 }, true, async () => undefined)).resolves.toBe("infra");
  });

  it("不是 125 / 255、不是 podman 后端或没有宿主机路径：infra，不读文件", async () => {
    let read = false;
    const spy = async () => ((read = true), 0);
    await expect(reviseGateExit({ exitCode: 1 }, true, spy)).resolves.toBe("infra");
    await expect(reviseGateExit({ exitCode: 125 }, false, spy)).resolves.toBe("infra");
    await expect(reviseGateExit({ exitCode: 125 }, true, undefined)).resolves.toBe("infra");
    expect(read).toBe(false);
  });
});

describe("unverifiedHold（#928 打回：landTicket / rebaseAndMerge 的留 PR 判定锁进纯函数）", () => {
  it("带标记：返回留 PR 原因 reasonGateUnverifiedPass，中英两份——变异验证：恒返回 null 此用例变红，两处调用方会自动合并", () => {
    expect(unverifiedHold({ unverifiedPass: { podmanCode: 125 } }, messages("zh"))).toBe(messages("zh").reasonGateUnverifiedPass(125));
    expect(unverifiedHold({ unverifiedPass: { podmanCode: 255 } }, messages("en"))).toBe(messages("en").reasonGateUnverifiedPass(255));
  });

  it("没带标记（正常通过 / 失败 / 恢复路径没有这个字段）：null，正常往下走", () => {
    expect(unverifiedHold({}, messages("zh"))).toBeNull();
    expect(unverifiedHold({ unverifiedPass: undefined }, messages("zh"))).toBeNull();
    expect(unverifiedHold(undefined, messages("zh"))).toBeNull();
  });
});

describe("strictGatePass（#928 打回：fullGateAt 的兜底判定锁进纯函数）", () => {
  it("带标记：抛 GateInfraError 当基础设施故障——变异验证：去掉 throw 此用例变红，兜底 / 基线 / PR 验收会把它当通过", () => {
    expect(() => strictGatePass({ unverifiedPass: { podmanCode: 125 } })).toThrow(GateInfraError);
    expect(() => strictGatePass({ unverifiedPass: { podmanCode: 255 } })).toThrow(/255/);
  });

  it("没带标记：不抛，照常当通过", () => {
    expect(() => strictGatePass({})).not.toThrow();
  });
});

describe("gateResultLine（#922 之一）", () => {
  it("文件显示 0：按通过但不自动合并处理（文件可被伪造，#928 评审）", () => {
    expect(gateResultLine("42", 125, 0)).toBe("  ⚠ #42 podman 退出码 125，但门槛结果文件显示通过（结果文件可被门槛进程伪造），按通过处理但不自动合并");
  });

  it("文件显示非 0：按失败处理，写明退出码", () => {
    expect(gateResultLine("42", 255, 1)).toBe("  ⚠ #42 podman 退出码 255，但门槛结果文件显示失败（退出码 1），按失败处理");
  });

  it("英文", () => {
    try {
      setTermLanguage("en", {});
      expect(gateResultLine("42", 125, 0)).toBe("  ⚠ #42 podman exited with 125, but the gate result file shows passed (the file can be forged by gate processes); treating the gate as passed without auto-merge");
      expect(gateResultLine("42", 255, 1)).toBe("  ⚠ #42 podman exited with 255, but the gate result file shows failed (exit code 1); treating the gate as failed");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
