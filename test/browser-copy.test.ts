// test/browser-copy.test.ts —— 从沙箱收回 .browser-check/ 时不跟随任何符号链接（`src/browser-copy.ts`，#753）：
// PR 的代码能往 .browser-check/ 写链接，跟过去就会把宿主机文件读进报告或产物目录。
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyBrowserDir, readRegularFile } from "../src/browser-copy.ts";

const dirs: string[] = [];
/** 建一个用完即删的临时目录。 / Make a temp directory removed after each test. */
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "browser-copy-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 列出目录下全部条目（相对路径）。 / List every entry under a directory (relative paths). */
const walk = (d: string, pre = ""): string[] =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? [pre + e.name + "/", ...walk(join(d, e.name), pre + e.name + "/")] : [pre + e.name]);

describe("copyBrowserDir / readRegularFile：不跟随符号链接", () => {
  it("目录里的普通文件和子目录照常拷贝", () => {
    const root = tmp();
    const from = join(root, ".browser-check");
    mkdirSync(join(from, "sub"), { recursive: true });
    writeFileSync(join(from, "RESULT.md"), "- ✅ ok");
    writeFileSync(join(from, "01-a.png"), "png");
    writeFileSync(join(from, "sub", "n.txt"), "n");
    const to = join(root, "out");
    expect(copyBrowserDir(from, to)).toBe(true);
    expect(walk(to).sort()).toEqual(["01-a.png", "RESULT.md", "sub/", "sub/n.txt"]);
    expect(readRegularFile(join(to, "RESULT.md"))).toBe("- ✅ ok");
  });

  it("RESULT.md、截图、子目录是指向外面的链接时都跳过，读不到外面的内容", () => {
    const root = tmp();
    const outside = join(root, "host");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.env"), "TOKEN=host-secret");
    const from = join(root, "wt", ".browser-check");
    mkdirSync(from, { recursive: true });
    symlinkSync(join(outside, "secret.env"), join(from, "RESULT.md"));
    symlinkSync("../../host/secret.env", join(from, "01-x.png"));
    symlinkSync(outside, join(from, "dir"));
    writeFileSync(join(from, "02-ok.png"), "png");
    const to = join(root, "out");
    expect(copyBrowserDir(from, to)).toBe(true);
    expect(walk(to)).toEqual(["02-ok.png"]);
    expect(readRegularFile(join(to, "RESULT.md"))).toBeUndefined();
    // 源目录里的链接本身也不读 / the link in the source is not read either
    expect(readRegularFile(join(from, "RESULT.md"))).toBeUndefined();
  });

  it(".browser-check 本身是指向外面目录的链接时不拷，返回 false", () => {
    const root = tmp();
    const outside = join(root, "host");
    mkdirSync(outside);
    writeFileSync(join(outside, "RESULT.md"), "TOKEN=host-secret");
    writeFileSync(join(outside, "01-x.png"), "host");
    const wt = join(root, "wt");
    mkdirSync(wt);
    symlinkSync(outside, join(wt, ".browser-check"));
    const to = join(root, "out");
    expect(copyBrowserDir(join(wt, ".browser-check"), to)).toBe(false);
    expect(existsSync(to)).toBe(false);
  });

  it(".browser-check 不存在或是普通文件时返回 false", () => {
    const root = tmp();
    expect(copyBrowserDir(join(root, "none"), join(root, "out"))).toBe(false);
    writeFileSync(join(root, "file"), "x");
    expect(copyBrowserDir(join(root, "file"), join(root, "out"))).toBe(false);
    expect(readRegularFile(join(root, "none"))).toBeUndefined();
  });
});
