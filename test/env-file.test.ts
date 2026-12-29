// 容器 env 文件 helper（#1247，从 podman.ts 挪出）：键 / 值校验、0700 目录里的 0600 文件、withEnvFile 的「写 → 用 → 删」。
// Container env-file helpers (#1247, moved out of podman.ts): key / value validation, the 0600 file in a 0700 dir, and
// withEnvFile's write → use → remove round trip.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertEnvFilePair, withEnvFile, writeEnvFile } from "../src/sandbox/env-file.ts";
import { setTermLanguage } from "../src/term.ts";

describe("assertEnvFilePair", () => {
  setTermLanguage("zh", {});

  it.each([["A=B"], ["#C"], ["BAD KEY"], ["BA\nD"], ["BAD\tK"], ["BAD\0K"], [""]])("键非法（%j）：拒绝", (k) => {
    expect(() => assertEnvFilePair(k, "1")).toThrow(/env 文件/);
  });

  it.each([["line1\nline2"], ["a\rb"], ["a\0b"]])("值含换行或 NUL（%j）：拒绝，报错只写键名、不含值", (v) => {
    const err = (() => {
      try {
        assertEnvFilePair("SECRET", v);
        return undefined;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).toContain("SECRET");
    // 报错不含值：值可能是凭据，不能换个形式泄露。 / The error doesn't carry the value: values may be credentials and must not leak in another form.
    expect(err?.message).not.toContain("line1");
    expect(err?.message).not.toContain(v);
  });

  it("合法的键值不抛错", () => {
    expect(() => assertEnvFilePair("POSTGRES_PASSWORD", "p@ss w0rd=1")).not.toThrow();
    expect(() => assertEnvFilePair("HTTPS_PROXY", "http://x:3128")).not.toThrow();
  });
});

describe("writeEnvFile", () => {
  setTermLanguage("zh", {});

  it("文件 0600、目录 0700，每行一条 K=V", () => {
    const { dir, file } = writeEnvFile({ A: "1", HOST_TOKEN: "s3cret" });
    try {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const body = readFileSync(file, "utf8");
      expect(body).toContain("A=1");
      expect(body).toContain("HOST_TOKEN=s3cret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空 env 写出空文件（podman 接受空 env 文件，不为空 env 单独分支）", () => {
    const { dir, file } = writeEnvFile({});
    try {
      expect(readFileSync(file, "utf8")).toBe("");
      expect(readdirSync(dir)).toEqual(["env"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("键非法时在建目录之前抛错，不留副作用", () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("sandpipe-env-"));
    expect(() => writeEnvFile({ BAD: "1", "A=B": "2" })).toThrow(/env 文件/);
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith("sandpipe-env-"))).toEqual(before);
  });

  it("目录建在 os.tmpdir() 下、名字不可预测（mkdtemp），不在仓库里", () => {
    const { dir } = writeEnvFile({ A: "1" });
    try {
      expect(dir.startsWith(tmpdir())).toBe(true);
      expect(dir).toContain("sandpipe-env-");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("withEnvFile", () => {
  setTermLanguage("zh", {});

  it("fn 成功：返回 fn 的结果，用完连目录一起删掉", async () => {
    let seen: { file: string; mode: number; body: string } | undefined;
    const r = await withEnvFile({ POSTGRES_PASSWORD: "pw" }, async (file) => {
      seen = { file, mode: statSync(file).mode & 0o777, body: readFileSync(file, "utf8") };
      return "ok";
    });
    expect(r).toBe("ok");
    expect(seen?.mode).toBe(0o600);
    expect(seen?.body).toContain("POSTGRES_PASSWORD=pw");
    expect(existsSync(seen!.file)).toBe(false);
    expect(existsSync(join(seen!.file, ".."))).toBe(false);
  });

  it("fn 抛错：目录也删掉，原错误照样抛出", async () => {
    let file = "";
    const boom = new Error("podman run failed");
    await expect(
      withEnvFile({ A: "1" }, async (f) => {
        file = f;
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(file, ".."))).toBe(false);
  });

  it("键非法时抛校验错、fn 不被调用", async () => {
    let called = false;
    await expect(withEnvFile({ "A=B": "1" }, async () => { called = true; })).rejects.toThrow(/env 文件/);
    expect(called).toBe(false);
  });

  it("空 env 照样走一遍：传给 fn 一个空文件", async () => {
    let body: string | undefined;
    await withEnvFile({}, async (f) => {
      body = readFileSync(f, "utf8");
    });
    expect(body).toBe("");
  });

  it("写目录用 0700 的 mkdtemp（临时目录里不落别的名字）", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "envfile-scratch-"));
    mkdirSync(join(scratch, "keep"), { recursive: true });
    try {
      await withEnvFile({ A: "1" }, async () => {});
      // 临时目录里只剩测试自己建的内容。 / Only the test's own content remains under the temp dir.
      expect(readdirSync(tmpdir()).filter((n) => n.startsWith("sandpipe-env-"))).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
