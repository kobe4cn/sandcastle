// 控制台自己的 podman 执行器 podmanTimed（#1130）：execFile 带 timeout / killSignal，超时在子进程层杀掉
// 进程（podmanWithTimeout 的 Promise.race 只是不再等，进程会活着拖住 podman）；killed 错误抛
// 「podman X 超时（5 秒）」，其他错误抛「podman X 失败：<message>」且 message 先过 redactKnown。
// mock 对整个文件生效（照 sandbox-podman.test.ts 的写法），所以单开一个文件。
// The console's own podman executor podmanTimed (#1130): execFile carries timeout / killSignal, so a timeout
// kills the process at the child-process layer (podmanWithTimeout's Promise.race only stops waiting and the
// process would stay alive pinning podman); a killed error throws "podman X timed out (5s)", other errors throw
// "podman X failed: <message>" with the message through redactKnown first. The mock applies to the whole file
// (following sandbox-podman.test.ts), so this lives in its own file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { podmanTimed } from "../src/console/infra-env.ts";
import { setTermLanguage } from "../src/term.ts";

const execCalls = vi.hoisted(() => [] as { args: string[]; opts: Record<string, unknown> | undefined }[]);
const execReply = vi.hoisted(() => ({ fn: undefined as ((args: string[]) => { error?: Error; stdout?: string }) | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const fake = (_cmd: string, args: string[], opts: unknown, callback: (error: Error | null, stdout: string) => void) => {
    execCalls.push({ args, opts: opts as Record<string, unknown> | undefined });
    const r = execReply.fn?.(args) ?? { stdout: "ok" };
    if (r.error) callback(r.error, r.stdout ?? "");
    else callback(null, r.stdout ?? "");
  };
  return { ...actual, execFile: fake as unknown as typeof actual.execFile };
});

describe("podmanTimed（#1130 控制台专用执行器）", () => {
  beforeEach(() => {
    execCalls.length = 0;
    execReply.fn = undefined;
    setTermLanguage("zh", {});
    resetSecretsForTest();
  });
  afterEach(() => {
    setTermLanguage("zh", {});
    resetSecretsForTest();
  });

  it("execFile 传 timeout: 5000 与 killSignal: SIGKILL——超时在子进程层杀掉进程，不只是不再等", async () => {
    execReply.fn = () => ({ stdout: "a1\n" });
    await expect(podmanTimed(["ps", "-aq"])).resolves.toBe("a1\n");
    expect(execCalls).toEqual([{ args: ["ps", "-aq"], opts: expect.objectContaining({ timeout: 5000, killSignal: "SIGKILL" }) }]);
  });

  it("killed 错误（execFile 超时杀进程置位）→ 抛「podman inspect 超时（5 秒）」，文本与 podmanWithTimeout 兜底一致", async () => {
    execReply.fn = () => ({ error: Object.assign(new Error("Command failed"), { killed: true, signal: "SIGKILL" }) });
    await expect(podmanTimed(["inspect", "a1"])).rejects.toThrow("podman inspect 超时（5 秒）");
  });

  it("英文文案：killed 错误抛 timed out (5s)、其他错误抛 failed", async () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    execReply.fn = () => ({ error: Object.assign(new Error("Command failed"), { killed: true, signal: "SIGKILL" }) });
    await expect(podmanTimed(["ps"])).rejects.toThrow("podman ps timed out (5s)");
    execReply.fn = () => ({ error: new Error("connection refused") });
    await expect(podmanTimed(["ps", "-a"])).rejects.toThrow("podman ps failed: connection refused");
  });

  it("其他错误 → 抛「podman ps 失败：<message>」，message 先过 redactKnown（命令行里的秘密变 ***）", async () => {
    const secret = "podman-timed-hush-value";
    registerSecret(secret);
    execReply.fn = () => ({ error: new Error(`Command failed: podman ps --format ${secret}\nconnection refused`) });
    const err = await podmanTimed(["ps"]).then(
      () => {
        throw new Error("本应 reject / should have rejected");
      },
      (e: Error) => e,
    );
    expect(err.message).toContain("podman ps 失败：");
    expect(err.message).toContain("***");
    expect(err.message).not.toContain(secret);
  });
});
