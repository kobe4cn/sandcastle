// src/projects.ts（#1318，工厂总览一）：本机项目登记文件与 sandpipe projects 子命令。测试用 mkdtempSync 建临时目录
// 当 XDG_CONFIG_HOME 与假项目（.sandcastle/sandcastle.config.ts 空文件），直接调 projects([...], env) 捕获 stdout /
// stderr，不起子进程；终端语言 vitest 固定 zh，英文文案单独一条。
// src/projects.ts (#1318, factory overview 1): the local project registry and the sandpipe projects subcommands.
// Tests mkdtempSync a temp directory as XDG_CONFIG_HOME plus fake projects (an empty .sandcastle/sandcastle.config.ts),
// calling projects([...], env) directly and capturing stdout / stderr, no subprocess; the terminal language is pinned
// to zh by vitest, with one separate test for the English copy.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSandpipeProject, projects, projectsFile, readProjects, type ProjectEntry } from "../src/projects.ts";
import { setTermLanguage } from "../src/term.ts";

let log: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
const printed = () => log.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
const printedError = () => error.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");

beforeEach(() => {
  setTermLanguage("zh", {});
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
});

/** 新临时目录。 / A fresh temp directory. */
const root = () => mkdtempSync(join(tmpdir(), "sc-projects-"));

/** 假 sandpipe 项目：目录 + .sandcastle/sandcastle.config.ts 空文件。 / A fake sandpipe project: a directory with an empty .sandcastle/sandcastle.config.ts. */
const fakeProject = (base: string, name = "proj"): string => {
  const dir = join(base, name);
  mkdirSync(join(dir, ".sandcastle"), { recursive: true });
  writeFileSync(join(dir, ".sandcastle", "sandcastle.config.ts"), "");
  return dir;
};

/** env：只带 XDG_CONFIG_HOME，其余走进程默认（HOME 不用改，projectsFile 认显式 env）。 / The env: only XDG_CONFIG_HOME; the rest stays at the process default (projectsFile honours the explicit env, HOME untouched). */
const envOf = (xdg: string): NodeJS.ProcessEnv => ({ XDG_CONFIG_HOME: xdg });
const regFile = (xdg: string) => join(xdg, "sandpipe", "projects.json");
const registered = (xdg: string): ProjectEntry[] => JSON.parse(readFileSync(regFile(xdg), "utf8")) as ProjectEntry[];
const bytes = (xdg: string) => readFileSync(regFile(xdg), "utf8");

/**
 * 项目的符号链接写法（#1397）：leaf 是软链接直接指到项目目录，parent 是软链接在上级目录（macOS 的 /var → /private/var 就是
 * 这一种）。CI 的 Linux 上 /tmp 不是链接，/var 的回归靠这两种形状覆盖。
 * The project's symlink spellings (#1397): "leaf" is a symlink pointing at the project directory itself, "parent" a
 * linked ancestor directory (the shape of macOS's /var → /private/var). /tmp is not a link on the Linux CI, so these
 * two shapes stand in for the /var regression.
 */
const LINK_SHAPES = ["leaf", "parent"] as const;
const linkSpelling = (base: string, dir: string, shape: (typeof LINK_SHAPES)[number]): string => {
  const link = join(base, shape);
  symlinkSync(shape === "leaf" ? dir : base, link);
  return shape === "leaf" ? link : join(link, basename(dir));
};

describe("projectsFile", () => {
  it("XDG_CONFIG_HOME 优先，空串视同没设，没设回 ~/.config（home 照 cacheRoot 用 os.homedir()）", () => {
    expect(projectsFile({ XDG_CONFIG_HOME: "/x" })).toBe("/x/sandpipe/projects.json");
    expect(projectsFile({ XDG_CONFIG_HOME: "" })).toBe(join(homedir(), ".config", "sandpipe", "projects.json"));
  });
});

describe("readProjects", () => {
  it("文件不存在按空列表（ok:true）", () => {
    const xdg = root();
    expect(readProjects(regFile(xdg))).toEqual({ ok: true, list: [] });
  });

  it("坏 JSON、空白文件、不是数组都 ok:false 且 error 提文件路径", () => {
    const xdg = root();
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), "{ not json");
    const bad = readProjects(regFile(xdg));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("不是合法 JSON");
    writeFileSync(regFile(xdg), "   \n");
    expect(readProjects(regFile(xdg)).ok).toBe(false);
    writeFileSync(regFile(xdg), '{"path": "/a"}');
    const notArray = readProjects(regFile(xdg));
    expect(notArray.ok).toBe(false);
    if (!notArray.ok) expect(notArray.error).toContain("JSON 数组");
    if (!notArray.ok) expect(notArray.error).toContain(regFile(xdg));
  });

  it("项结构不对（数字 / null / 缺 path / path 非字符串 / name 非字符串 / 空串）都 ok:false", () => {
    const xdg = root();
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    for (const list of [[12], [null], [{}], [{ path: 3 }], [{ path: "/a", name: 4 }], [""]]) {
      writeFileSync(regFile(xdg), JSON.stringify(list));
      expect(readProjects(regFile(xdg)).ok, JSON.stringify(list)).toBe(false);
    }
  });

  it("字符串项当 path；带 name 的对象原样读回", () => {
    const xdg = root();
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), JSON.stringify(["/a/b", { path: "/c/d", name: "别名" }, { path: "/e/f" }]));
    expect(readProjects(regFile(xdg))).toEqual({
      ok: true,
      list: [{ path: "/a/b" }, { path: "/c/d", name: "别名" }, { path: "/e/f" }],
    });
  });

  it("超过 1 MB 按坏文件处理，不读内容", () => {
    const xdg = root();
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), "[".repeat(1024 * 1024 + 1));
    const over = readProjects(regFile(xdg));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error).toContain("1 MB");
  });
});

describe("isSandpipeProject", () => {
  it("有 .sandcastle/sandcastle.config.ts 的目录才是 sandpipe 项目", () => {
    const base = root();
    const dir = fakeProject(base);
    expect(isSandpipeProject(dir)).toBe(true);
    expect(isSandpipeProject(base)).toBe(false);
    expect(isSandpipeProject(join(base, "nope"))).toBe(false);
    // 配置文件叫别的名字不算。 / A differently named config does not count.
    const wrong = join(base, "wrong");
    mkdirSync(join(wrong, ".sandcastle"), { recursive: true });
    writeFileSync(join(wrong, ".sandcastle", "sandcastle.config.js"), "");
    expect(isSandpipeProject(wrong)).toBe(false);
  });
});

describe("projects 命令", () => {
  it("add 绝对路径 + --name：写进登记文件，stdout 带显示名与路径，退出码 0", () => {
    const xdg = root();
    const dir = fakeProject(xdg);
    projects(["add", dir, "--name", "示例项目"], envOf(xdg));
    // 登记与显示的都是真实路径（#1397）：macOS 的临时目录 /var 是 /private/var 的符号链接。
    // Both the stored and the printed path are the real one (#1397): macOS's /var tmpdir symlinks to /private/var.
    expect(registered(xdg)).toEqual([{ path: realpathSync(dir), name: "示例项目" }]);
    expect(printed()).toContain("示例项目");
    expect(printed()).toContain(realpathSync(dir));
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("add 相对路径先 resolve 成绝对路径再存；不带 --name 的条目没有 name 键", () => {
    const xdg = root();
    const dir = fakeProject(xdg);
    const start = process.cwd();
    process.chdir(xdg);
    try {
      projects(["add", "proj"], envOf(xdg));
    } finally {
      process.chdir(start);
    }
    // 相对路径按 process.cwd() 展开，而 cwd 是真实路径：macOS 的临时目录 /var 是 /private/var 的符号链接，比对真实路径。
    // A relative path resolves against process.cwd(), which is the real path: macOS's /var tmpdir symlinks to /private/var, so compare real paths.
    expect(registered(xdg)).toEqual([{ path: realpathSync(dir) }]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("add 路径不存在：退出码 1、友好报错，登记文件不创建", () => {
    const xdg = root();
    projects(["add", join(xdg, "gone")], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("路径不存在");
    expect(existsSync(regFile(xdg))).toBe(false);
  });

  it("add 目录存在但不是 sandpipe 项目：退出码 1、报错带判定标准", () => {
    const xdg = root();
    const plain = join(xdg, "plain");
    mkdirSync(plain, { recursive: true });
    projects(["add", plain], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("不是 sandpipe 项目");
    expect(printedError()).toContain(".sandcastle/sandcastle.config.ts");
    expect(existsSync(regFile(xdg))).toBe(false);
  });

  it("add 重复登记（等价路径写法也算）：退出码 1，文件仍只有一条", () => {
    const xdg = root();
    const dir = fakeProject(xdg);
    projects(["add", dir], envOf(xdg));
    process.exitCode = 0;
    projects(["add", join(xdg, ".", "proj")], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("已经登记");
    expect(registered(xdg)).toEqual([{ path: realpathSync(dir) }]);
  });

  it("add 经符号链接（链接指到目录本身或链接在上级目录）：文件里存的是真实路径", () => {
    for (const shape of LINK_SHAPES) {
      const xdg = root();
      const dir = fakeProject(xdg);
      const real = realpathSync(dir);
      projects(["add", linkSpelling(xdg, dir, shape)], envOf(xdg));
      expect(registered(xdg), shape).toEqual([{ path: real }]);
      expect(printed(), shape).toContain(`已登记 proj：${real}`);
      expect(process.exitCode ?? 0, shape).toBe(0);
    }
  });

  it("同一个目录换符号链接的写法再 add：报已登记、退出码 1，文件仍只有一条（两种先后都一样）", () => {
    for (const shape of LINK_SHAPES) {
      for (const firstViaLink of [false, true]) {
        const xdg = root();
        const dir = fakeProject(xdg);
        const real = realpathSync(dir);
        const link = linkSpelling(xdg, dir, shape);
        const label = `${shape}，先登记${firstViaLink ? "软链接写法" : "真实路径"}`;
        projects(["add", firstViaLink ? link : real], envOf(xdg));
        process.exitCode = 0;
        projects(["add", firstViaLink ? real : link], envOf(xdg));
        expect(process.exitCode, label).toBe(1);
        expect(printedError(), label).toContain("已经登记过");
        // 报错里显示的是真实路径。 / The error names the real path.
        expect(printedError(), label).toContain(real);
        expect(registered(xdg), label).toEqual([{ path: real }]);
      }
    }
  });

  it("登记文件里的坏路径（不存在、相对路径、控制字符含 NUL、反斜杠、近形字符、超长）不挡 add / remove：取不到真实路径就按 resolve 后的写法比", () => {
    const xdg = root();
    const dir = fakeProject(xdg);
    const real = realpathSync(dir);
    const odd = ["/does/not/exist", "relative/proj", "with\tnul\0", "tab\tline\nreturn\r", "back\\slash", "＼全角", `/${"x".repeat(5000)}`];
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), JSON.stringify(odd.map((path) => ({ path }))));
    projects(["add", dir], envOf(xdg));
    expect(process.exitCode ?? 0).toBe(0);
    expect(registered(xdg)).toEqual([...odd.map((path) => ({ path })), { path: real }]);
    process.exitCode = 0;
    projects(["remove", real], envOf(xdg));
    expect(registered(xdg)).toEqual(odd.map((path) => ({ path })));
    expect(process.exitCode ?? 0).toBe(0);
    // 目标这边同样取不到真实路径：不抛，照旧报路径不存在 / 按写法删掉自己那一条。
    // A target with no real path behaves the same: no throw, the missing-path error as before / its own row removed by spelling.
    process.exitCode = 0;
    projects(["add", "no\0such"], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("路径不存在");
    process.exitCode = 0;
    projects(["remove", "with\tnul\0"], envOf(xdg));
    expect(process.exitCode ?? 0).toBe(0);
    expect(registered(xdg)).toEqual(odd.filter((path) => path !== "with\tnul\0").map((path) => ({ path })));
  });

  it("add 时登记文件损坏：退出码 1、报错且不覆盖原文件（fail-closed）", () => {
    const xdg = root();
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), "{ broken");
    const dir = fakeProject(xdg);
    projects(["add", dir], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("不是合法 JSON");
    expect(bytes(xdg)).toBe("{ broken");
    expect(statSync(regFile(xdg)).size).toBe("{ broken".length);
  });

  it("remove 按绝对路径删：文件里少一条，等价写法也认", () => {
    const xdg = root();
    const dir = fakeProject(xdg);
    projects(["add", dir], envOf(xdg));
    projects(["remove", join(xdg, ".", "proj")], envOf(xdg));
    expect(registered(xdg)).toEqual([]);
    expect(printed()).toContain("已移除");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("remove 换符号链接写法能删掉真实路径的条目，反过来也认", () => {
    for (const shape of LINK_SHAPES) {
      for (const removeViaLink of [false, true]) {
        const xdg = root();
        const dir = fakeProject(xdg);
        const real = realpathSync(dir);
        const link = linkSpelling(xdg, dir, shape);
        const label = `${shape}，用${removeViaLink ? "软链接写法" : "真实路径"}删`;
        projects(["add", removeViaLink ? real : link], envOf(xdg));
        process.exitCode = 0;
        projects(["remove", removeViaLink ? link : real], envOf(xdg));
        expect(registered(xdg), label).toEqual([]);
        expect(printed(), label).toContain("已移除");
        expect(process.exitCode ?? 0, label).toBe(0);
      }
    }
  });

  it("旧文件里存的没解析过的符号链接写法：按真实路径 add 报已登记、remove 能删掉，别的条目不动", () => {
    for (const shape of LINK_SHAPES) {
      const xdg = root();
      const dir = fakeProject(xdg);
      const other = fakeProject(xdg, "other");
      const real = realpathSync(dir);
      const link = linkSpelling(xdg, dir, shape);
      const label = shape;
      // #1397 之前的版本原样存 resolve 后的写法。 / Versions before #1397 stored the resolved spelling as is.
      mkdirSync(join(xdg, "sandpipe"), { recursive: true });
      writeFileSync(regFile(xdg), JSON.stringify([{ path: link, name: "别名" }, { path: realpathSync(other) }]));
      projects(["add", real], envOf(xdg));
      expect(process.exitCode, label).toBe(1);
      expect(printedError(), label).toContain("已经登记过");
      expect(bytes(xdg), label).toBe(JSON.stringify([{ path: link, name: "别名" }, { path: realpathSync(other) }]));
      process.exitCode = 0;
      projects(["remove", real], envOf(xdg));
      expect(process.exitCode ?? 0, label).toBe(0);
      expect(printed(), label).toContain(`已移除 ${real}`);
      expect(registered(xdg), label).toEqual([{ path: realpathSync(other) }]);
    }
  });

  it("旧文件里同一个目录存成两条（没解析的写法 + 真实路径）：remove 一次都删掉", () => {
    for (const shape of LINK_SHAPES) {
      const xdg = root();
      const dir = fakeProject(xdg);
      const real = realpathSync(dir);
      const link = linkSpelling(xdg, dir, shape);
      mkdirSync(join(xdg, "sandpipe"), { recursive: true });
      writeFileSync(regFile(xdg), JSON.stringify([{ path: link }, { path: real }]));
      projects(["remove", real], envOf(xdg));
      expect(registered(xdg), shape).toEqual([]);
      process.exitCode = 0;
      writeFileSync(regFile(xdg), JSON.stringify([{ path: link }, { path: real }]));
      projects(["remove", link], envOf(xdg));
      expect(registered(xdg), shape).toEqual([]);
      expect(process.exitCode ?? 0, shape).toBe(0);
    }
  });

  it("目录已删除时 remove 照旧按 resolve 后的路径删除", () => {
    const xdg = root();
    const dir = fakeProject(xdg);
    const real = realpathSync(dir);
    projects(["add", dir], envOf(xdg));
    process.exitCode = 0;
    rmSync(dir, { recursive: true, force: true });
    projects(["remove", real], envOf(xdg));
    expect(registered(xdg)).toEqual([]);
    expect(printed()).toContain(`已移除 ${real}`);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("remove 未登记的路径：退出码 1、友好报错", () => {
    const xdg = root();
    projects(["remove", join(xdg, "nowhere")], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("没有登记");
  });

  it("remove 时登记文件损坏：退出码 1、不覆盖原文件", () => {
    const xdg = root();
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), "{ broken");
    projects(["remove", join(xdg, "a")], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(bytes(xdg)).toBe("{ broken");
  });

  it("list 文件不存在：提示用 sandpipe projects add 登记，退出码 0", () => {
    const xdg = root();
    projects(["list"], envOf(xdg));
    expect(printed()).toContain("sandpipe projects add");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("list 列出显示名与路径，目录已不存在的标出；字符串项按 path 显示", () => {
    const xdg = root();
    const dir = fakeProject(xdg, "alive");
    const gone = fakeProject(xdg, "gone");
    rmSync(gone, { recursive: true, force: true });
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), JSON.stringify([{ path: dir, name: "活着" }, gone, { path: "/somewhere/else", name: "外来" }]));
    projects(["list"], envOf(xdg));
    const out = printed();
    expect(out).toContain("活着");
    expect(out).toContain(dir);
    expect(out).toContain(basename(gone));
    expect(out).toContain("目录不存在");
    expect(out).toContain("外来");
    expect(out).toContain("/somewhere/else");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("list 时登记文件损坏：退出码 1", () => {
    const xdg = root();
    mkdirSync(join(xdg, "sandpipe"), { recursive: true });
    writeFileSync(regFile(xdg), '{"path": "/a"}');
    projects(["list"], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("JSON 数组");
  });

  it("不认识的子命令、缺路径、多余参数：退出码 1 带用法行", () => {
    const xdg = root();
    projects(["frobnicate"], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("sandpipe projects");
    process.exitCode = 0;
    projects(["add"], envOf(xdg));
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("sandpipe projects");
    process.exitCode = 0;
    projects(["remove", "/a", "/b"], envOf(xdg));
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    projects(["list", "extra"], envOf(xdg));
    expect(process.exitCode).toBe(1);
  });
});

describe("英文文案", () => {
  it("报错与提示都随 SANDPIPE_LANG=en 切英文", () => {
    const xdg = root();
    const plain = join(xdg, "plain");
    mkdirSync(plain, { recursive: true });
    setTermLanguage("en", {});
    try {
      projects(["add", join(xdg, "gone")], envOf(xdg));
      expect(printedError()).toContain("No such path");
      process.exitCode = 0;
      projects(["add", plain], envOf(xdg));
      expect(printedError()).toContain("Not a sandpipe project");
      process.exitCode = 0;
      const dir = fakeProject(xdg);
      projects(["add", dir], envOf(xdg));
      projects(["add", dir], envOf(xdg));
      expect(printedError()).toContain("Already registered");
      process.exitCode = 0;
      projects(["remove", join(xdg, "nowhere")], envOf(xdg));
      expect(printedError()).toContain("not registered");
      process.exitCode = 0;
      projects(["list"], envOf(root()));
      expect(printed()).toContain("No projects registered yet");
      expect(printed()).toContain("sandpipe projects add");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
