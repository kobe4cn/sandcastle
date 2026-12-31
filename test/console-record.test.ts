// 控制台运行记录（#1381，工厂总览七-1）的测试：consoleRecordPath；writeConsoleRecord 建父目录、只落 pid / 端口 /
// 启动时间三个键、后写的顶掉先写的、不留临时文件、写失败只告警不抛；readConsoleUrl 的校验（文件缺失、空串、坏 JSON、
// 非对象、端口不在 1–65535、pid 不是正整数、pid 不活、超过大小上限、路径不是普通文件、探测抛错都回 null）；
// removeConsoleRecord 只删 pid 与端口都是自己的那份（同项目两个控制台先起的退出不删后起的），删失败只告警不抛。
// Tests for the console run record (#1381, factory overview 7-1): consoleRecordPath; writeConsoleRecord creating
// the parent directory, landing only the pid / port / start-time keys, a later write replacing an earlier one,
// no temp file left behind, and a failed write only warning; readConsoleUrl's validation (a missing file, an empty
// string, bad JSON, a non-object, a port outside 1–65535, a non-positive-integer pid, a dead pid, over the size
// cap, a path that is not a regular file and a throwing probe all answer null); removeConsoleRecord removing only
// the record whose pid and port are its own (with two consoles on one project the earlier one's exit keeps the
// later one's), and a failed removal only warning.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONSOLE_RECORD_MAX_BYTES, consoleRecordPath, readConsoleUrl, removeConsoleRecord, writeConsoleRecord } from "../src/console/console-record.ts";
import { deadPid } from "./fixtures.ts";
import { pidAlive } from "../src/lifecycle.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** 建临时目录，用例结束统一清理。 / A temp directory, cleaned up together after each test. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-record-"));
  dirs.push(d);
  return d;
};

/** 挡掉 console.warn 并返回桩（告警只给终端看，用例里断言调用次数）。 / Silences console.warn and hands back the spy (the warning is terminal-only; cases assert its call count). */
const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => {});

const REC = { pid: 4242, port: 4321, startedAt: "2026-12-31T03:00:00.000Z" };
const alive4242 = (pid: number): boolean => pid === 4242;

/** 直接往磁盘放一份运行记录原文（绕过 writeConsoleRecord，用来造坏记录）。 / Puts raw record text on disk, bypassing writeConsoleRecord to build broken records. */
const put = (root: string, text: string): string => {
  const path = consoleRecordPath(root);
  mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
  writeFileSync(path, text);
  return path;
};

describe("consoleRecordPath", () => {
  it("运行记录在 <root>/.sandcastle/logs/console.json", () => {
    expect(consoleRecordPath("/tmp/proj")).toBe(join("/tmp/proj", ".sandcastle", "logs", "console.json"));
  });
});

describe("writeConsoleRecord / readConsoleUrl", () => {
  it("写：父目录没有就建，文件里正好是 pid、端口、启动时间三个键，目录里不留临时文件、不告警；读回 http://127.0.0.1:<端口>/", () => {
    const root = tempDir();
    const warn = quiet();
    writeConsoleRecord(root, REC);
    const path = consoleRecordPath(root);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(REC);
    expect(readdirSync(join(root, ".sandcastle", "logs"))).toEqual(["console.json"]);
    expect(warn).not.toHaveBeenCalled();
    expect(readConsoleUrl(root, alive4242)).toBe("http://127.0.0.1:4321/");
  });

  it("调用方多传的字段（token）不进文件：落盘的只有三个键", () => {
    const root = tempDir();
    quiet();
    // 变量（不是字面量）带多余字段不需要断言就能传进去，照调用方手滑的样子。 / A variable (not a literal) carries
    // the extra field in without a cast — the way a caller slips up.
    const sloppy = { ...REC, token: "ghp-never-on-disk-aaaa" };
    writeConsoleRecord(root, sloppy);
    const text = readFileSync(consoleRecordPath(root), "utf8");
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["pid", "port", "startedAt"]);
    expect(text).not.toContain("ghp-never-on-disk");
    expect(text).not.toContain("token");
  });

  it("后写的顶掉先写的（同项目后起的控制台覆盖记录）", () => {
    const root = tempDir();
    quiet();
    writeConsoleRecord(root, REC);
    writeConsoleRecord(root, { pid: 5252, port: 5432, startedAt: "2026-12-31T04:00:00.000Z" });
    expect(readConsoleUrl(root, (pid) => pid === 5252)).toBe("http://127.0.0.1:5432/");
    // 先起的那份已经被顶掉：按它的 pid 读不到。 / The earlier record is gone: its pid no longer reads back.
    expect(readConsoleUrl(root, alive4242)).toBeNull();
    expect(readdirSync(join(root, ".sandcastle", "logs"))).toEqual(["console.json"]);
  });

  it("缺省探测 pidAlive：本进程的 pid 算在跑，已经退出的子进程 pid 不算", () => {
    quiet();
    const live = tempDir();
    writeConsoleRecord(live, { ...REC, pid: process.pid });
    expect(readConsoleUrl(live, pidAlive)).toBe("http://127.0.0.1:4321/");
    const dead = tempDir();
    const gone = deadPid();
    expect(pidAlive(gone)).toBe(false);
    writeConsoleRecord(dead, { ...REC, pid: gone });
    expect(readConsoleUrl(dead, pidAlive)).toBeNull();
  });

  it("写失败只告警不抛：.sandcastle/logs 是个普通文件时建不了目录，告警一句带路径，原文件不动", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"));
    writeFileSync(join(root, ".sandcastle", "logs"), "占位");
    const warn = quiet();
    expect(() => writeConsoleRecord(root, REC)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("运行记录写不进");
    expect(String(warn.mock.calls[0][0])).toContain(consoleRecordPath(root));
    expect(readFileSync(join(root, ".sandcastle", "logs"), "utf8")).toBe("占位");
  });

  it("写失败只告警不抛：console.json 被一个非空目录占着时 rename 失败，临时文件清掉不留残留", () => {
    const root = tempDir();
    mkdirSync(join(consoleRecordPath(root), "child"), { recursive: true });
    const warn = quiet();
    expect(() => writeConsoleRecord(root, REC)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(readdirSync(join(root, ".sandcastle", "logs"))).toEqual(["console.json"]);
  });

  it("写失败的告警有英文文案", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"));
    writeFileSync(join(root, ".sandcastle", "logs"), "占位");
    const warn = quiet();
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      writeConsoleRecord(root, REC);
      expect(String(warn.mock.calls[0][0])).toContain("the factory overview won't show this console as running");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });
});

describe("readConsoleUrl 校验（任何一条不满足都当没在跑）", () => {
  it("文件不存在 → null", () => {
    expect(readConsoleUrl(tempDir(), alive4242)).toBeNull();
  });

  it.each([
    ["空串", ""],
    ["只有空白", " \n\t"],
    ["坏 JSON", "{"],
    ["坏 JSON（截断）", '{"pid":4242,"port":4321'],
    ["JSON 数组", JSON.stringify([REC])],
    ["JSON 字符串", JSON.stringify("x")],
    ["JSON 数字", "12"],
    ["JSON null", "null"],
    ["JSON true", "true"],
    ["端口 0", JSON.stringify({ ...REC, port: 0 })],
    ["端口 65536", JSON.stringify({ ...REC, port: 65536 })],
    ["端口 70000", JSON.stringify({ ...REC, port: 70000 })],
    ["端口负数", JSON.stringify({ ...REC, port: -1 })],
    ["端口小数", JSON.stringify({ ...REC, port: 4321.5 })],
    ["端口是字符串", JSON.stringify({ ...REC, port: "4321" })],
    ["端口缺失", JSON.stringify({ pid: 4242, startedAt: REC.startedAt })],
    ["pid 0", JSON.stringify({ ...REC, pid: 0 })],
    ["pid 负数", JSON.stringify({ ...REC, pid: -4242 })],
    ["pid 小数", JSON.stringify({ ...REC, pid: 4242.5 })],
    ["pid 是字符串", JSON.stringify({ ...REC, pid: "4242" })],
    ["pid 缺失", JSON.stringify({ port: 4321, startedAt: REC.startedAt })],
    ["pid 超出安全整数", '{"pid":9007199254740993,"port":4321}'],
    ["pid 是 Infinity（1e400）", '{"pid":1e400,"port":4321}'],
    ["startedAt 里有裸 TAB（JSON 不合法）", '{"pid":4242,"port":4321,"startedAt":"a\tb"}'],
    ["startedAt 里有裸换行（JSON 不合法）", '{"pid":4242,"port":4321,"startedAt":"a\nb"}'],
    ["startedAt 里有裸回车（JSON 不合法）", '{"pid":4242,"port":4321,"startedAt":"a\rb"}'],
    ["结尾一个落单的反斜杠", '{"pid":4242,"port":4321,"startedAt":"x"}\\'],
    ["startedAt 的转义没闭合（反斜杠收尾）", '{"pid":4242,"port":4321,"startedAt":"abc\\'],
    ["全角数字的 pid 与 port（非 ASCII 近形字符）", '{"pid":４２４２,"port":４３２１}'],
    ["带 BOM", `﻿${JSON.stringify(REC)}`],
    ["NUL 字节", `\u0000${JSON.stringify(REC)}`],
  ])("%s → null", (_name, text) => {
    const root = tempDir();
    put(root, text);
    expect(readConsoleUrl(root, alive4242)).toBeNull();
  });

  it.each([
    ["端口 1", 1, "http://127.0.0.1:1/"],
    ["端口 65535", 65535, "http://127.0.0.1:65535/"],
  ])("%s 是合法端口 → 给 consoleUrl", (_name, port, url) => {
    const root = tempDir();
    put(root, JSON.stringify({ ...REC, port }));
    expect(readConsoleUrl(root, alive4242)).toBe(url);
  });

  it("JSON 允许的空白（换行、TAB、回车）与转义反斜杠不影响判定；多出来的键不参与判定", () => {
    const root = tempDir();
    put(root, '{\n\t"pid"\r\n: 4242, "port" : 4321, "startedAt": "a\\\\b\\u0000c", "token": "x", "nested": {"a": [1]}}');
    expect(readConsoleUrl(root, alive4242)).toBe("http://127.0.0.1:4321/");
  });

  it("startedAt 不参与判定（#1381 的校验只有大小、对象、端口、pid 四条）：缺了或不是字符串也照常给", () => {
    const root = tempDir();
    put(root, '{"pid":4242,"port":4321}');
    expect(readConsoleUrl(root, alive4242)).toBe("http://127.0.0.1:4321/");
    put(root, '{"pid":4242,"port":4321,"startedAt":12}');
    expect(readConsoleUrl(root, alive4242)).toBe("http://127.0.0.1:4321/");
  });

  it("pid 不活 → null（探测结果说了算，记录写得再对也没用）", () => {
    const root = tempDir();
    put(root, JSON.stringify(REC));
    expect(readConsoleUrl(root, () => false)).toBeNull();
    expect(readConsoleUrl(root, (pid) => pid !== 4242)).toBeNull();
  });

  it("探测函数抛错 → null（fail-closed，不冒充在跑、不往外抛）", () => {
    const root = tempDir();
    put(root, JSON.stringify(REC));
    expect(readConsoleUrl(root, () => { throw new Error("probe blew up"); })).toBeNull();
  });

  it("超过大小上限 → null；恰好到上限照常给；上限可以用参数放宽", () => {
    const root = tempDir();
    const json = JSON.stringify({ ...REC, startedAt: "s".repeat(3000) });
    put(root, json);
    expect(readConsoleUrl(root, alive4242)).toBe("http://127.0.0.1:4321/");
    const atCap = put(root, `${json}${" ".repeat(CONSOLE_RECORD_MAX_BYTES - Buffer.byteLength(json))}`);
    expect(readFileSync(atCap).length).toBe(CONSOLE_RECORD_MAX_BYTES);
    expect(readConsoleUrl(root, alive4242)).toBe("http://127.0.0.1:4321/");
    put(root, `${json}${" ".repeat(CONSOLE_RECORD_MAX_BYTES - Buffer.byteLength(json) + 1)}`);
    expect(readConsoleUrl(root, alive4242)).toBeNull();
    // 同一份超限的记录，上限放宽到 8 KB 就读得到：挡住它的是上限本身。 / The same over-cap record reads back
    // once the cap is widened to 8 KB: the cap itself is what stopped it.
    expect(readConsoleUrl(root, alive4242, 8192)).toBe("http://127.0.0.1:4321/");
    // 一次塞满 1 MB 的垃圾同样 null。 / A full megabyte of padding answers null as well.
    put(root, `${" ".repeat(1024 * 1024)}${JSON.stringify(REC)}`);
    expect(readConsoleUrl(root, alive4242)).toBeNull();
  });

  it("路径不是普通文件 → null、不抛：是个目录时不读", () => {
    const root = tempDir();
    mkdirSync(consoleRecordPath(root), { recursive: true });
    expect(readConsoleUrl(root, alive4242)).toBeNull();
  });

  it("路径不是普通文件 → null、不读：是个管道（FIFO）时立刻回，不卡在打开上", () => {
    const root = tempDir();
    const path = consoleRecordPath(root);
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    execFileSync("mkfifo", [path]);
    expect(readConsoleUrl(root, alive4242)).toBeNull();
  });
});

describe("removeConsoleRecord", () => {
  it("只删自己的：pid 或端口有一个对不上都不删，都对上才删；删完文件不在", () => {
    const root = tempDir();
    const path = consoleRecordPath(root);
    const warn = quiet();
    writeConsoleRecord(root, REC);
    removeConsoleRecord(root, { pid: 4242, port: 5432 });
    expect(existsSync(path)).toBe(true);
    removeConsoleRecord(root, { pid: 5252, port: 4321 });
    expect(existsSync(path)).toBe(true);
    expect(readConsoleUrl(root, alive4242)).toBe("http://127.0.0.1:4321/");
    removeConsoleRecord(root, { pid: 4242, port: 4321 });
    expect(existsSync(path)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("同项目两个控制台：后起的覆盖记录，先起的退出不删后起的，后起的退出才删", () => {
    const root = tempDir();
    const path = consoleRecordPath(root);
    quiet();
    const first = { pid: 7, port: 1001 };
    const second = { pid: 7, port: 1002 };
    writeConsoleRecord(root, { ...first, startedAt: REC.startedAt });
    writeConsoleRecord(root, { ...second, startedAt: REC.startedAt });
    removeConsoleRecord(root, first);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject(second);
    // 同一个 pid 开的两个控制台靠端口分彼此：后起的关掉时记录还是它的，照删。 / Two consoles from one pid
    // tell each other apart by the port: when the later one closes the record is still its own, so it goes.
    removeConsoleRecord(root, second);
    expect(existsSync(path)).toBe(false);
  });

  it("记录不是自己的就不动：坏 JSON、不是普通文件（目录 / 管道）都留着，不告警", () => {
    const warn = quiet();
    const garbage = tempDir();
    put(garbage, "不是 JSON");
    removeConsoleRecord(garbage, { pid: 4242, port: 4321 });
    expect(readFileSync(consoleRecordPath(garbage), "utf8")).toBe("不是 JSON");
    const dir = tempDir();
    mkdirSync(consoleRecordPath(dir), { recursive: true });
    removeConsoleRecord(dir, { pid: 4242, port: 4321 });
    expect(existsSync(consoleRecordPath(dir))).toBe(true);
    const fifo = tempDir();
    mkdirSync(join(fifo, ".sandcastle", "logs"), { recursive: true });
    execFileSync("mkfifo", [consoleRecordPath(fifo)]);
    removeConsoleRecord(fifo, { pid: 4242, port: 4321 });
    expect(existsSync(consoleRecordPath(fifo))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("文件本来就不在（启动时没写成、已被删）：不抛、不告警", () => {
    const warn = quiet();
    expect(() => removeConsoleRecord(tempDir(), { pid: 4242, port: 4321 })).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  it.skipIf(process.getuid?.() === 0)("删失败只告警不抛：目录不可写时 unlink 报错，告警一句带路径，文件还在", () => {
    const root = tempDir();
    const logs = join(root, ".sandcastle", "logs");
    writeConsoleRecord(root, REC);
    chmodSync(logs, 0o500);
    const warn = quiet();
    try {
      expect(() => removeConsoleRecord(root, { pid: 4242, port: 4321 })).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("运行记录删不掉");
      expect(String(warn.mock.calls[0][0])).toContain(consoleRecordPath(root));
      expect(existsSync(consoleRecordPath(root))).toBe(true);
    } finally {
      chmodSync(logs, 0o700);
    }
  });
});
