import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inOnlyScope, nextScope, onlyReloadAction, parseOnly, renderOnly, resolveOnlyRoots, writeOnlyAtomic } from "../src/only-scope.ts";
import { onlyTicketNumbers } from "../src/lifecycle.ts";
import { expandOnly, type OnlyExpansion } from "../src/guide.ts";

describe("parseOnly（#874：only.txt 的名单解析）", () => {
  it("逗号分隔", () => {
    expect(parseOnly("12,13")).toEqual(["12", "13"]);
  });

  it("换行分隔，每行一个议题", () => {
    expect(parseOnly("12\n13")).toEqual(["12", "13"]);
  });

  it("逗号和换行混用、两端空白去掉", () => {
    expect(parseOnly("12,\n13, 14")).toEqual(["12", "13", "14"]);
  });

  it("# 开头的行整行是注释，空行跳过", () => {
    expect(parseOnly("# 只做这两张\n12\n\n  # 13 之后再放开\n13")).toEqual(["12", "13"]);
  });

  it("逗号后面带 # 的议题引用照 onlyTicketNumbers 去掉开头的 #（12, #13）", () => {
    expect(parseOnly("12, #13")).toEqual(["12", "13"]);
  });

  it("重复出现的议题只留一次，顺序按第一次出现", () => {
    expect(parseOnly("12,13,12")).toEqual(["12", "13"]);
  });

  it("CRLF 换行也认", () => {
    expect(parseOnly("12\r\n13\r\n")).toEqual(["12", "13"]);
  });

  it("空串、只有注释和空行的内容返回空数组（不限范围）", () => {
    expect(parseOnly("")).toEqual([]);
    expect(parseOnly("# 注释\n\n# 另一条注释\n")).toEqual([]);
  });

  it("控制字符与超长内容不崩：两端的空白（含 TAB、CR）去掉，内部的原样留着（解析不出时由调用方沿用上一轮并警告）", () => {
    expect(parseOnly("\t12\t,\r13\r")).toEqual(["12", "13"]);
    const long = "9".repeat(5000);
    expect(parseOnly(long)).toEqual([long]);
  });
});

describe("renderOnly（#1058：控制台保存时重写 only.txt 的排版）", () => {
  it("旧文本里 # 开头的整行注释按原顺序放最前面、原样保留（含缩进与全角内容）", () => {
    expect(renderOnly("# 只做这两张\n12\n\n  # 13 之后再放开\n13", [14])).toBe("# 只做这两张\n  # 13 之后再放开\n14\n");
  });

  it("议题号去重、升序、每行一个、行首不带 #", () => {
    expect(renderOnly("", [13, 12, 13])).toBe("12\n13\n");
    expect(renderOnly("# 注释\n", [15, 12, 15, 14])).toBe("# 注释\n12\n14\n15\n");
  });

  it("parseOnly(renderOnly(...)) 往返：写出的内容解析回同一批号", () => {
    const old = "# 手写的注释\n12,13";
    const out = renderOnly(old, [12, 13, 14]);
    expect(onlyTicketNumbers(parseOnly(out))).toEqual([12, 13, 14]);
  });

  it("旧文本为空（首次新建）时只写议题号行", () => {
    expect(renderOnly("", [12])).toBe("12\n");
  });
});

describe("writeOnlyAtomic（#1058：only.txt 的原子写）", () => {
  it("写入内容逐字节等于传入文本，写完目录里没有 .tmp- 残留", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandpipe-only-scope-"));
    try {
      const path = join(dir, "only.txt");
      writeOnlyAtomic(path, "# 注释\n12\n13\n");
      expect(readFileSync(path, "utf8")).toBe("# 注释\n12\n13\n");
      expect(readdirSync(dir).filter((n) => n.includes(".tmp-"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("目录不存在时先建再写（首台机器没建过 .sandcastle/ 也能保存）", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandpipe-only-scope-"));
    try {
      const path = join(dir, "sub", "only.txt");
      writeOnlyAtomic(path, "12\n");
      expect(readFileSync(path, "utf8")).toBe("12\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("临时路径已存在（比如别人预先放好的符号链接）时独占创建失败：报错、链接指向的文件原样、链接本身不动", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandpipe-only-scope-"));
    try {
      const victim = join(dir, "victim.txt");
      writeFileSync(victim, "别动我\n");
      const path = join(dir, "only.txt");
      // 固定后缀注入让临时路径可预测，先在它上面放一个符号链接。 / The fixed suffix injection makes the temp
      // path predictable so a symlink can be planted there first.
      symlinkSync(victim, `${path}.tmp-${process.pid}-fixed`);
      expect(() => writeOnlyAtomic(path, "12\n", "fixed")).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("别动我\n");
      expect(existsSync(path)).toBe(false);
      // 链接本身还在：独占创建没写成、也没把不是我们建的路径清掉。 / The link itself survives: the exclusive
      // create never succeeded and never removed a path we did not create.
      expect(existsSync(`${path}.tmp-${process.pid}-fixed`)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("写失败（rename 提交不了，目标是目录）后不留 .tmp- 临时文件，目录里原有内容不动", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandpipe-only-scope-"));
    try {
      const target = join(dir, "only.txt");
      mkdirSync(target);
      expect(() => writeOnlyAtomic(target, "12\n")).toThrow();
      expect(readdirSync(dir)).toEqual(["only.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("覆盖已有文件时旧内容被整体替换（rename 语义，不是追加）", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandpipe-only-scope-"));
    try {
      const path = join(dir, "only.txt");
      writeFileSync(path, "99\n");
      writeOnlyAtomic(path, "12\n");
      expect(readFileSync(path, "utf8")).toBe("12\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveOnlyRoots（#874：文件优先于环境变量）", () => {
  it("文件存在时以文件为准，整体替换环境变量，不取并集（从文件删掉的议题不能靠环境变量留下）", () => {
    expect(resolveOnlyRoots("12", "13,14")).toEqual(["12"]);
  });

  it("文件不存在（undefined）时用环境变量", () => {
    expect(resolveOnlyRoots(undefined, "13,14")).toEqual(["13", "14"]);
  });

  it("文件为空（或只有注释）表示不限范围，环境变量还设着也一样", () => {
    expect(resolveOnlyRoots("", "13")).toEqual([]);
    expect(resolveOnlyRoots("# 全部先停一停\n", "13")).toEqual([]);
  });

  it("文件和环境变量都没有时是空数组（不限范围）", () => {
    expect(resolveOnlyRoots(undefined, undefined)).toEqual([]);
  });

  it("环境变量不套注释规则：开头的 # 是议题引用、不是注释（#12 只做 #12，不能放开成不限范围）", () => {
    expect(resolveOnlyRoots(undefined, "#12")).toEqual(["12"]);
    expect(resolveOnlyRoots(undefined, " #12,#13")).toEqual(["12", "13"]);
    expect(resolveOnlyRoots(undefined, "12, 12 ,,13")).toEqual(["12", "13"]);
  });

  it("文件里行首的 #12 仍然是注释（文件规则不变）", () => {
    expect(resolveOnlyRoots("#12", "13")).toEqual([]);
    expect(resolveOnlyRoots("#12\n14", "13")).toEqual(["14"]);
  });
});

describe("nextScope（#874：重读后重建范围）", () => {
  // 一个议题的正文只写 ## Split into 清单，其余部分无关。 / A ticket body holding only the ## Split into list; the rest doesn't matter here.
  const split = (children: number[]) => `## What to build\n\n做。\n\n## Split into\n\n${children.map((n) => `- [ ] #${n} 子议题`).join("\n")}`;

  it("根议题和展开出的后代都在 scope 里，byRoot 按根议题分账", () => {
    const expansion = expandOnly([12], (n) => (n === 12 ? split([13]) : undefined));
    const { scope, byRoot } = nextScope([12], new Map(), expansion);
    expect([...scope].sort()).toEqual(["12", "13"]);
    expect(byRoot.get(12)).toEqual(new Set([13]));
  });

  it("两个调度轮之间往名单加一个议题：新根进 scope，旧根已展开的后代保留", () => {
    const first = expandOnly([12], (n) => (n === 12 ? split([13]) : undefined));
    const pass1 = nextScope([12], new Map(), first);
    const second = expandOnly([12, 15], (n) => (n === 12 ? split([13]) : n === 15 ? split([16]) : undefined));
    const pass2 = nextScope([12, 15], pass1.byRoot, second);
    expect([...pass2.scope].sort()).toEqual(["12", "13", "15", "16"]);
    expect(pass2.byRoot.get(12)).toEqual(new Set([13]));
    expect(pass2.byRoot.get(15)).toEqual(new Set([16]));
  });

  it("从名单移出的根议题连同它拆出的后代一起离开 scope，byRoot 里也不再保留", () => {
    const first = expandOnly([12], (n) => (n === 12 ? split([13]) : undefined));
    const pass1 = nextScope([12], new Map(), first);
    const pass2 = nextScope([15], pass1.byRoot, undefined);
    expect([...pass2.scope]).toEqual(["15"]);
    expect(pass2.byRoot.has(12)).toBe(false);
    expect(pass2.byRoot.get(15)).toEqual(new Set());
  });

  it("根议题还在名单里时，上一轮展开的后代不丢：这轮展开失败（descendants 空）也保留", () => {
    const first = expandOnly([12], (n) => (n === 12 ? split([13]) : undefined));
    const pass1 = nextScope([12], new Map(), first);
    const failed: OnlyExpansion = { descendants: new Map([[12, []]]), split: new Set() };
    const pass2 = nextScope([12], pass1.byRoot, failed);
    expect(pass2.byRoot.get(12)).toEqual(new Set([13]));
    expect([...pass2.scope].sort()).toEqual(["12", "13"]);
    // 还没来得及展开（expansion 缺省）也保留上一轮的后代。 / Also kept when the expansion hasn't run yet (undefined).
    const pass3 = nextScope([12], pass1.byRoot, undefined);
    expect(pass3.byRoot.get(12)).toEqual(new Set([13]));
  });

  it("新一轮展开出的后代并进上一轮的，重复的议题只算一次", () => {
    const first = expandOnly([12], (n) => (n === 12 ? split([13]) : undefined));
    const pass1 = nextScope([12], new Map(), first);
    const second = expandOnly([12], (n) => (n === 12 ? split([13, 14]) : n === 13 ? split([14]) : undefined));
    const pass2 = nextScope([12], pass1.byRoot, second);
    expect(pass2.byRoot.get(12)).toEqual(new Set([13, 14]));
    expect([...pass2.scope].sort()).toEqual(["12", "13", "14"]);
  });
});

describe("inOnlyScope（#961：## Parent 指向的父议题在名单里也认）", () => {
  it("议题号本身在名单里就算，不看正文", () => {
    expect(inOnlyScope(12, "", [12])).toBe(true);
    expect(inOnlyScope(12, "## What to build\n\n做。", [12, 15])).toBe(true);
  });

  it("父议题在名单里：## Parent 标题同一行写议题号", () => {
    expect(inOnlyScope(500, "## Parent #494\n\n做。", [494])).toBe(true);
  });

  it("父议题在名单里：## Parent 下一行写议题号；同一个议题号重复出现去重后仍恰好一个，照认", () => {
    expect(inOnlyScope(500, "## Parent\n\n#494\n\n做。", [494])).toBe(true);
    expect(inOnlyScope(500, "## Parent\n\n#494\n\n（再提一次 #494）", [494])).toBe(true);
  });

  it("父议题不在名单里的子议题不算", () => {
    expect(inOnlyScope(500, "## Parent\n\n#494", [15])).toBe(false);
  });

  it("正文没有 ## Parent 段不算：别处的 #494 不当父议题", () => {
    expect(inOnlyScope(500, "## What to build\n\n照 #494 做。", [494])).toBe(false);
  });

  it("畸形 Parent fail-closed：两个不同议题号（孙议题的 `#494（由 #500 拆出）`）不认 Parent", () => {
    expect(inOnlyScope(600, "## Parent\n\n#494（由 #500 拆出）", [494, 500])).toBe(false);
  });

  it("畸形 Parent fail-closed：#0 和超出安全整数的超长数字不认 Parent", () => {
    expect(inOnlyScope(600, "## Parent #0", [0])).toBe(false);
    expect(inOnlyScope(600, "## Parent #99999999999999999999", [99999999999999999999])).toBe(false);
  });

  it("只认一层不递归：孙议题的 Parent 指向名单里议题的子议题不算", () => {
    // 名单里只有 12；13 是 12 拆出的子议题；孙议题 14 的 Parent 指向 13——不往上爬，不算。
    expect(inOnlyScope(14, "## Parent #13", [12])).toBe(false);
  });
});

describe("onlyReloadAction（#874：重读后本轮怎么处理范围，解析不出时不放开）", () => {
  const roots = (fileText: string | undefined, env?: string) => onlyTicketNumbers(resolveOnlyRoots(fileText, env));

  it("上一轮不限范围 + 文件内容解析不出（abc）：本轮不领新议题，不能沿用成不限范围", () => {
    expect(onlyReloadAction(roots("abc"), false)).toEqual({ kind: "pause" });
  });

  it("上一轮有范围 + 文件内容解析不出（abc）：沿用上一轮", () => {
    expect(onlyReloadAction(roots("abc"), true)).toEqual({ kind: "keep" });
  });

  it("空文件（含只有注释）：不限范围，上一轮有没有范围都一样", () => {
    expect(onlyReloadAction(roots("", "13"), true)).toEqual({ kind: "replace", roots: [] });
    expect(onlyReloadAction(roots("# 先放开\n", "13"), false)).toEqual({ kind: "replace", roots: [] });
  });

  it("合法议题号：整体替换，上一轮有没有范围都一样", () => {
    expect(onlyReloadAction(roots("12, #13"), false)).toEqual({ kind: "replace", roots: [12, 13] });
    expect(onlyReloadAction(roots("12"), true)).toEqual({ kind: "replace", roots: [12] });
  });

  it("读不了（undefined，同解析不出）：上一轮不限范围也不放开", () => {
    expect(onlyReloadAction(undefined, false)).toEqual({ kind: "pause" });
  });

  it("上一轮已暂停 + 仍解析不出（abc）：继续暂停，不是「沿用上一轮的范围」（#891）", () => {
    expect(onlyReloadAction(roots("abc"), true, true)).toEqual({ kind: "stillPaused" });
    expect(onlyReloadAction(undefined, false, true)).toEqual({ kind: "stillPaused" });
  });

  it("上一轮已暂停 + 解析得出：整体替换并解除暂停", () => {
    expect(onlyReloadAction(roots("12"), true, true)).toEqual({ kind: "replace", roots: [12] });
  });

  it("prevPaused 缺省（false）：老行为不变", () => {
    expect(onlyReloadAction(roots("abc"), true)).toEqual({ kind: "keep" });
    expect(onlyReloadAction(undefined, false)).toEqual({ kind: "pause" });
  });
});
