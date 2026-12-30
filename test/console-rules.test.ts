// 看板规则卡（一）的数据层测试（#1341）：boardRules 从解析后的项目配置推出放行规则条目——全默认只出
// humanMerge / parallel / onePr，配置了保护路径才出 protected、开了浏览器验收才出 browser，条目顺序固定；
// 字符串字段按 sanitizeText → 控制台脱敏 → clipText 逐字段清洗（秘密先脱敏再截断、控制字符剥掉、超长逐条
// 截不丢条目）；loadProject 的 fresh 每次重读配置（改写后再读跟着变，不带 fresh 照旧命中缓存）；ui() 的接线
// 源码锁（ui() 成功路径在测试里跑不起来，靠源码锁钉住 fresh 重读不被人摘掉）。
// The board rules card's (part 1) data-layer tests (#1341): boardRules derives the merge-rule entries from a
// resolved project config — defaults emit only humanMerge / parallel / onePr, protected appears only with
// protected paths configured and browser only with browser acceptance on, in a fixed order; string fields are
// cleaned per field through sanitizeText → console redaction → clipText (secrets redacted before clipping,
// control characters stripped, overlong values clipped one by one without dropping the entry); loadProject's
// fresh re-reads the config on every call (a rewrite shows up in the next read, the old behavior still hits the
// cache); and a source lock on ui()'s wiring (ui()'s success path cannot run in tests, so the lock pins the
// fresh re-read against being dropped).
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadProject, resolveProject, type Project, type ProjectProfile } from "../src/profile.ts";
import { boardRules, type BoardRule } from "../src/console/rules.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 最小可用的解析配置（resolveProject 硬性要求 install 与 gate，isolation 给空实现）。 / A minimal resolvable config (resolveProject hard-requires install and gate; isolation gets a stub). */
const projectOf = (over: Partial<ProjectProfile> = {}): Project =>
  resolveProject({ install: { onSandboxReady: "x" }, gate: { script: () => "true", testFile: /t/, typecheck: "true" }, isolation: { env: () => ({}) }, ...over });

describe("boardRules（#1341）", () => {
  it("全默认：只出 humanMerge（默认标签名）、parallel（默认 2）、onePr，保护路径与浏览器验收条目不出现（#1341 验收标准 1）", () => {
    expect(boardRules(projectOf())).toEqual([
      { kind: "humanMerge", label: "sandcastle:human-merge" },
      { kind: "parallel", n: 2 },
      { kind: "onePr" },
    ]);
  });

  it("只配保护路径：protected 条目打头、paths 逐条取 .source 原样；浏览器验收没配不冒出 browser 条目（#1341 验收标准 1）", () => {
    const p = projectOf({ protectedPaths: [/^src\/trust\.ts$/i, /^docs\//] });
    expect(boardRules(p)).toEqual([
      { kind: "protected", paths: ["^src\\/trust\\.ts$", "^docs\\/"] },
      { kind: "humanMerge", label: "sandcastle:human-merge" },
      { kind: "parallel", n: 2 },
      { kind: "onePr" },
    ]);
  });

  it("开浏览器验收（pagePaths 非空）：browser 条目出现在 humanMerge 与 parallel 之间；13 条保护路径一条不少（#1341 验收标准 1，别按整体截掉条目）", () => {
    const paths = Array.from({ length: 13 }, (_, i) => new RegExp(`^src/m${i}/`));
    const p = projectOf({ protectedPaths: paths, browser: { pagePaths: [/^src\/console\//] } });
    const kinds: BoardRule["kind"][] = [];
    for (const r of boardRules(p)) kinds.push(r.kind);
    expect(kinds).toEqual(["protected", "humanMerge", "browser", "parallel", "onePr"]);
    expect((boardRules(p)[0] as { paths: string[] }).paths).toHaveLength(13);
  });

  it("改 maxParallel 与 humanMerge 标签名：条目带配置里的实际值（#1341 验收标准 1）", () => {
    const p = projectOf({ maxParallel: 5, labels: { humanMerge: "hm" } });
    expect(boardRules(p)).toContainEqual({ kind: "parallel", n: 5 });
    expect(boardRules(p)).toContainEqual({ kind: "humanMerge", label: "hm" });
  });
});

describe("boardRules 的逐字段清洗（#1341 验收标准 3）", () => {
  it("路径 .source 依次过 sanitizeText → redact → clipText：控制字符与双向控制符剥掉", () => {
    const p = projectOf({ protectedPaths: [new RegExp("a\u0007b\u202ec")] });
    expect((boardRules(p)[0] as { paths: string[] }).paths).toEqual(["abc"]);
  });

  it("秘密先脱敏再截断：redact 在 clip 之前跑，整段秘密不会只剩半段", () => {
    const src = "a".repeat(100) + "hush-hush-token-tail";
    const p = projectOf({ protectedPaths: [new RegExp(src)] });
    const out = boardRules(p, (s) => s.replaceAll("hush-hush", "***"));
    // 100 + 3 + 11 = 114 码点没超 200：脱敏后的条目完整保留，原文秘密消失。 / 100 + 3 + 11 = 114 code
    // points, under the cap: the redacted entry survives whole and the raw secret is gone.
    expect((out[0] as { paths: string[] }).paths).toEqual(["a".repeat(100) + "***-token-tail"]);
  });

  it("超长的 source 逐条截到上限，条目本身不丢、同一规则里的其他路径照带", () => {
    const p = projectOf({ protectedPaths: [new RegExp("x".repeat(300)), /^docs\//] });
    const out = boardRules(p)[0] as { paths: string[] };
    expect(out.paths).toHaveLength(2);
    // 截断处带省略号、总长仍不超上限 200：截掉的正则不会被看成另一条完整正则（#1341 浏览器验收）。 / A clipped
    // source ends in an ellipsis within the 200 cap, so it never reads as a different, complete regex.
    expect(Array.from(out.paths[0] ?? "")).toHaveLength(200);
    expect(out.paths[0]).toBe("x".repeat(199) + "…");
    expect(out.paths[1]).toBe("^docs\\/");
  });

  it("恰好 200 码点的 source 整条保留、不加省略号；131 码点的（本仓库最长那条的长度）也整条放下", () => {
    const p = projectOf({ protectedPaths: [new RegExp("y".repeat(200)), new RegExp("z".repeat(131))] });
    expect((boardRules(p)[0] as { paths: string[] }).paths).toEqual(["y".repeat(200), "z".repeat(131)]);
  });

  it("本仓库真实配置的保护路径一条不截：每条 source 原样出现在条目里（#1341 浏览器验收发现 131 码点那条被截）", async () => {
    const p = await loadProject(resolve(".sandcastle"));
    const out = boardRules(p)[0] as { kind: string; paths: string[] };
    expect(out.kind).toBe("protected");
    expect(out.paths).toEqual(p.protectedPaths.map((re) => re.source));
  });

  it("超长的 humanMerge 标签名截到 60 码点、末尾带省略号", () => {
    const out = boardRules(projectOf({ labels: { humanMerge: "L".repeat(80) } }));
    expect(out).toContainEqual({ kind: "humanMerge", label: "L".repeat(59) + "…" });
  });

  it("humanMerge 标签名走同一套清洗：控制字符剥掉、redact 注入的替换生效", () => {
    const p = projectOf({ labels: { humanMerge: "hm\u0007hush-hush" } });
    const out = boardRules(p, (s) => s.replaceAll("hush-hush", "***"));
    expect(out).toContainEqual({ kind: "humanMerge", label: "hm***" });
  });
});

describe("loadProject 的 fresh（#1341）", () => {
  it("改写配置后 fresh 再读跟着变；不带 fresh 照旧命中 ESM 缓存回旧值", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-rules-"));
    dirs.push(dir);
    const cfg = join(dir, "sandcastle.config.ts");
    const body = (n: number) =>
      `import { defineProject } from ${JSON.stringify(resolve("src/profile.ts"))};\nexport default defineProject({ maxParallel: ${n}, install: { onSandboxReady: "x" }, isolation: { env: () => ({}) } });`;
    writeFileSync(cfg, body(5));
    expect((await loadProject(dir)).maxParallel).toBe(5);
    // 同 URL 命中缓存：改写后不带 fresh 仍旧值——这正是控制台读数必须带 fresh 的原因。 / The same URL hits
    // the cache: after a rewrite, without fresh the old value stays — exactly why the console's reads pass fresh.
    writeFileSync(cfg, body(7));
    utimesSync(cfg, new Date(), new Date(Date.now() + 5_000));
    expect((await loadProject(dir)).maxParallel).toBe(5);
    // fresh 每次把 mtime 拼进 URL 击穿缓存：读到新值，再改写再读又变。 / fresh splices the mtime into the URL
    // each time to bust the cache: the new value arrives, and another rewrite shows up in another read.
    expect((await loadProject(dir, { fresh: true })).maxParallel).toBe(7);
    writeFileSync(cfg, body(9));
    utimesSync(cfg, new Date(), new Date(Date.now() + 10_000));
    expect((await loadProject(dir, { fresh: true })).maxParallel).toBe(9);
  });
});

describe("ui() 的 rules 接线源码锁（#1341）", () => {
  it("ui() 注入的 rules 每次请求 fresh 重读配置再过 boardRules（带控制台脱敏）——ui() 成功路径测试跑不起来，靠源码锁钉住", () => {
    const src = readFileSync(resolve("src/console/server.ts"), "utf8");
    expect(src).toContain("loadProject(undefined, { fresh: true })");
    expect(src).toContain("boardRules(p, consoleRedactor(root))");
  });
});
