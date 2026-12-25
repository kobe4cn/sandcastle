// 静态报告（S11b，#287）：renderReport 把 #286 的产物索引渲染成一份本地 HTML（议题 → 交付 → 尝试、失败事件表、
// 截图相对路径引用、日志链接），report 命令解析议题号、空数据不写文件、结束时打印报告路径。
// 数据文本全部转义，越出 root 的绝对路径不渲染成 href / src。report 现在是 async：配了 artifacts.s3 时尽力读
// 项目配置、建索引前从 S3 镜像补下载本地缺的交付（S12a-3，#338），测试都注入抛错的 loadProject，避免动态读到
// 本仓库真实的 .sandcastle 配置。
// The static report (S11b, #287): renderReport turns #286's delivery index into one local HTML (issue → delivery →
// attempt, the failure-event table, screenshots referenced by relative path, log links), and the report command
// parses the issue number, writes nothing when there's no data and prints the report path when done.
// All data text is escaped, and an absolute path escaping root never becomes an href / src. report is async now: with
// artifacts.s3 set it reads the project config best-effort and backfills deliveries missing locally from the S3 mirror
// before building the index (S12a-3, #338); tests inject a throwing loadProject so this repo's real .sandcastle
// config is never read dynamically.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildManifest, localArtifactStore } from "../src/artifacts.ts";
import type { DeliveryState } from "../src/delivery-state.ts";
import { buildDeliveryIndex } from "../src/delivery-index.ts";
import { escapeHtml, renderReport, report } from "../src/report.ts";
import { setTermLanguage } from "../src/term.ts";

/** 假凭据（只作为测试值出现，从不是真凭据）；长于 8 个字符才会被扫描。 / A fake credential (a test value only, never real); longer than 8 characters so the scan picks it up. */
const TOKEN = "sk-report-FAKE-0123456789";

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "report-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

/** 建一个文件（相对路径可带子目录）。 / Create a file (the relative path may contain subdirectories). */
const file = (root: string, rel: string, content = "x") => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
};

/** 报告输出目录（report() 用同一个）。 / The report output directory (the one report() uses). */
const outDir = (root: string) => join(root, ".sandcastle", "logs", "reports");

/** 抛错的 loadProject：注入它，避免 report 动态读到本仓库真实的 .sandcastle 配置。 / A throwing loadProject: injected so report never dynamically reads this repo's real .sandcastle config. */
const noConfig = async (): Promise<never> => {
  throw new Error("no project config in tests");
};

/** 耗时文案由 deliveryAgeMs 的 Date.now 推出，两次渲染可能差一个刻度，比较 HTML 前剥掉。 / The age text is derived from deliveryAgeMs's Date.now and can straddle a tick between two renders; strip it before comparing HTML. */
const withoutAge = (html: string) => html.replace(/ <small>\((?:耗时|age) [^<]*<\/small>/g, "");

/** 一份最小可用的交付状态。 / A minimal usable delivery state. */
const state = (issue: string, delivery: string, attempt: number, extra: Partial<DeliveryState> = {}): DeliveryState => ({
  repo: "/repo",
  issue,
  delivery,
  attempt,
  phase: "gate",
  phaseResult: "ok",
  attempts: attempt,
  baseSha: "base",
  headSha: "head",
  ...extra,
});

/** 把当前交付状态写进 deliveries/<议题>.json。 / Write the current delivery state to deliveries/<issue>.json. */
const saveState = (root: string, s: DeliveryState) => {
  file(root, join(".sandcastle", "logs", "deliveries", `${s.issue}.json`), JSON.stringify(s));
};

/** 造一个带产物和清单的尝试目录。churn 为 true 时改一个字节让校验失败。 / Stock an attempt directory with files and a manifest; churn true flips a byte so verification fails. */
const stockAttempt = (root: string, issue: string, delivery: string, attempt: number, churn = false) => {
  const store = localArtifactStore(root);
  const dir = store.dir(issue, delivery, attempt);
  file(dir, "RESULT.md", "ok");
  file(dir, "shots/01-login.png", "png1");
  const path = store.writeManifest(dir, buildManifest(dir, { issue, delivery, attempt, createdAt: "2026-11-29T00:00:00.000Z" }));
  if (churn) writeFileSync(join(dir, "shots", "01-login.png"), "pngX");
  return path;
};

/** 往 events.jsonl 追加几行。 / Append lines to events.jsonl. */
const saveEvents = (root: string, lines: object[]) => {
  file(root, join(".sandcastle", "logs", "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
};

const ev = (o: Partial<{ at: string; issue: string; delivery: string; attempt: number; phase: string; class: string; reason: string; evidence: string; exitCode: number; artifacts: { manifestPath: string; sha: string }[] }>) => ({
  at: "2026-11-29T00:00:00.000Z",
  phase: "gate",
  class: "code",
  reason: "tests failed",
  ...o,
});

beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(() => {
  setTermLanguage("zh", {});
  vi.restoreAllMocks();
  // report 会设 process.exitCode，测完还原，别影响 vitest 自己的退出码。 / report sets process.exitCode; restore it so vitest's own exit code is unaffected.
  process.exitCode = 0;
});

describe("renderReport", () => {
  it("两次交付各一次尝试：状态、清单结论、失败事件（类别 / 原因 / 证据 / 退出码）、截图与 RESULT.md、日志链接都覆盖，链接相对报告目录（验收标准 1、2）", () => {
    const root = tmp();
    const d1 = "12-20261128040506";
    const d2 = "12-20261129040506";
    stockAttempt(root, "12", d1, 1);
    stockAttempt(root, "12", d2, 1, true);
    saveState(root, state("12", d2, 1));
    saveEvents(root, [
      ev({ issue: "12", delivery: d1, attempt: 1, evidence: "Tests  failed", exitCode: 1 }),
      ev({ issue: "12", delivery: d2, attempt: 1, class: "transient", reason: "network down" }),
      ev({ issue: "12", phase: "start", class: "policy", reason: "runPolicy 为 enforce" }),
      ev({ phase: "start", class: "policy", reason: "orphan" }),
    ]);
    file(root, join(".sandcastle", "logs", "sandcastle-issue-12-implement-12-1.log"));
    file(root, join(".sandcastle", "logs", "gate-12-20261129040506.log"));

    const { html } = renderReport(buildDeliveryIndex(root), { root, outDir: outDir(root) });
    expect(html).toContain('lang="zh"');
    expect(html).toContain("sandpipe 交付报告");
    // 议题级状态只描述最近一次交付。 / The ticket-level state describes only the latest delivery.
    expect(html).toContain(d2);
    expect(html).toContain("gate");
    // 尝试：清单校验通过与失败两份结论都展示。 / Attempts: both the passing and failing manifest verdicts show.
    expect(html).toContain("sha256 不符（文件被改过）：shots/01-login.png");
    // 失败事件表：类别、原因、证据、退出码；类别和原因按界面语言显示（#394），认不出的原因（network down 等）原样。
    // The failure-event table: class, reason, evidence, exit code; the class and reason show in the interface language
    // (#394), unrecognized reasons (network down etc.) stay verbatim.
    expect(html).toContain("tests failed");
    expect(html).toContain("网络或服务暂时不可用");
    expect(html).toContain("network down");
    expect(html).toContain("Tests  failed");
    expect(html).toContain("1");
    expect(html).toContain("runPolicy 为 enforce");
    expect(html).toContain("orphan");
    // 截图与报告文件：相对报告目录的引用（relative 消掉公共前缀 .sandcastle），不拷贝文件。
    // Screenshot and report file: references relative to the report directory (relative drops the shared .sandcastle
    // prefix), no file copied.
    expect(html).toContain(`src="../../artifacts/12/${d1}/1/shots/01-login.png"`);
    expect(html).toContain(`href="../../artifacts/12/${d1}/1/RESULT.md"`);
    // 会话与门槛日志的链接。 / Links to the session and gate logs.
    expect(html).toContain(`href="../gate-12-20261129040506.log"`);
    expect(html).toContain(`href="../sandcastle-issue-12-implement-12-1.log"`);
  });

  it("失败事件表的原因和类别按界面语言显示（#394）：中文界面是中文、不再是英文码，翻译后的文本照旧转义", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    saveEvents(root, [ev({ issue: "12", delivery: d, attempt: 1, class: "resource", reason: "ticket budget exceeded" })]);
    const { html } = renderReport(buildDeliveryIndex(root, "12"), { root, outDir: outDir(root) });
    expect(html).toContain("资源超限");
    expect(html).toContain("单个议题预算超限");
    expect(html).not.toContain("ticket budget exceeded");
  });

  it("数据文本里的 HTML 全部转义（验收标准 2）", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveEvents(root, [ev({ issue: "12", delivery: d, attempt: 1, reason: '<script>alert("x")</script>', evidence: "<img src=x onerror=1>" })]);
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    const { html } = renderReport(buildDeliveryIndex(root, "12"), { root, outDir: outDir(root) });
    expect(html).toContain(escapeHtml('<script>alert("x")</script>'));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
  });

  it("状态里的目标分支显示在状态行（尝试数后面），没有时不出现（验收标准 2）", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1, { targetBranch: "feature/x" }));
    const withTarget = renderReport(buildDeliveryIndex(root, "12"), { root, outDir: outDir(root) });
    expect(withTarget.html).toContain("目标分支");
    expect(withTarget.html).toContain("feature/x");
    saveState(root, state("12", d, 1));
    const withoutTarget = renderReport(buildDeliveryIndex(root, "12"), { root, outDir: outDir(root) });
    expect(withoutTarget.html).not.toContain("目标分支");
  });

  it("越出 root 的绝对路径不出现在任何 href / src 里，只出转义文本（验收标准 2）", () => {
    const root = tmp();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    dirs.push(outside);
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1, { artifacts: [{ manifestPath: join(outside, "manifest.json"), sha: "aa" }] }));
    saveEvents(root, [ev({ issue: "12", delivery: d, attempt: 1, artifacts: [{ manifestPath: join(outside, "evil", "manifest.json"), sha: "bb" }] })]);
    const { html } = renderReport(buildDeliveryIndex(root, "12"), { root, outDir: outDir(root) });
    const attrs = [...html.matchAll(/(?:href|src)="([^"]*)"/g)].map((m) => m[1] ?? "");
    expect(attrs.length).toBeGreaterThan(0);
    for (const a of attrs) {
      expect(a).not.toContain(basename(outside));
      expect(a.startsWith("/")).toBe(false);
    }
    // 越界引用还在正文里（转义后的文本），读者知道有一份读不到的清单。 / The escaped reference stays in the text, so the reader knows an unreadable manifest exists.
    expect(html).toContain(escapeHtml(join(outside, "evil", "manifest.json")));
  });

  it("英文文案：报告标题和 lang 是英文（验收标准 3）", () => {
    setTermLanguage("en", {});
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    const { html } = renderReport(buildDeliveryIndex(root, "12"), { root, outDir: outDir(root) });
    expect(html).toContain('lang="en"');
    expect(html).toContain("sandpipe delivery report");
  });
});

describe("report", () => {
  it("带议题号写 <议题号>.html、不带写 all.html，打印报告路径、退出码 0（验收标准 1）", async () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await report(["12"], root, { loadProject: noConfig });
    expect(existsSync(join(outDir(root), "12.html"))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
    await report([], root, { loadProject: noConfig });
    expect(existsSync(join(outDir(root), "all.html"))).toBe(true);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain("all.html");
  });

  it("事件行的可选字段类型不对（exitCode 是 <script> 字符串、evidence 是数字）：整行跳过，不抛错、退出码不是 1、HTML 里没有 <script>（验收标准 2）", async () => {
    const root = tmp();
    const d = "5-20261129040506";
    stockAttempt(root, "5", d, 1);
    saveState(root, state("5", d, 1));
    saveEvents(root, [
      { ...ev({ issue: "5", delivery: d, attempt: 1 }), exitCode: "<script>alert(1)</script>" },
      { ...ev({ issue: "5", delivery: d, attempt: 1 }), evidence: 3 },
      ev({ issue: "5", delivery: d, attempt: 1, reason: "good line" }),
    ]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(report([], root, { loadProject: noConfig })).resolves.toBeUndefined();
    expect(process.exitCode ?? 0).not.toBe(1);
    const html = readFileSync(join(outDir(root), "all.html"), "utf8");
    expect(html).not.toContain("<script>");
    expect(html).toContain("good line");
  });

  it("议题号不是数字：报错、退出码 1、不写文件（验收标准 1）", async () => {
    const root = tmp();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await report(["abc"], root, { loadProject: noConfig });
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("议题号");
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(outDir(root))).toBe(false);
  });

  it("空 root：打印提示、退出码 0、不写文件（验收标准 1）", async () => {
    const root = tmp();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await report([], root, { loadProject: noConfig });
    expect(process.exitCode ?? 0).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).toContain("没有");
    expect(existsSync(outDir(root))).toBe(false);
  });

  it("英文提示：非数字议题号和空数据都按 termLanguage 输出（验收标准 3）", async () => {
    setTermLanguage("en", {});
    const root = tmp();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await report(["abc"], root, { loadProject: noConfig });
    expect(String(err.mock.calls[0]?.[0])).toContain("digits");
    await report([], root, { loadProject: noConfig });
    expect(String(log.mock.calls[0]?.[0])).toContain("No local data to report");
  });

  it("会话日志里有已知凭据的原值：逐处报「文件:行:列 键名」、退出码 1、不写报告文件，输出不含值（验收标准 1）", async () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    file(root, join(".sandcastle", "logs", "sandcastle-issue-12-implement-12-1.log"), `token ${TOKEN} 泄了`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await report(["12"], root, { loadProject: noConfig, secrets: [{ key: "FAKE_TOKEN", value: TOKEN }] });
    expect(process.exitCode).toBe(1);
    const lines = err.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /sandcastle-issue-12-implement-12-1\.log:1:\d+ FAKE_TOKEN/.test(l))).toBe(true);
    for (const l of lines) expect(l).not.toContain(TOKEN);
    expect(existsSync(outDir(root))).toBe(false);
  });

  it("项目配置写了自定义目标键（#1043）：不注入 secrets，扫描也认 .env 里该键的值、按键名报、退出码 1、不写报告（验收标准 1）", async () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    file(root, join(".sandcastle", ".env"), "MY_HOOK=https://hooks.example.com/RePoRtFaKe123456\n");
    file(root, join(".sandcastle", "logs", "sandcastle-issue-12-implement-12-1.log"), "pushed to https://hooks.example.com/RePoRtFaKe123456");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await report(["12"], root, {
      loadProject: async () => ({ notify: { env: "SANDPIPE_NOTIFY_WEBHOOK", targets: [{ env: "MY_HOOK", format: "generic", minLevel: "remind" }] } }),
    });
    expect(process.exitCode).toBe(1);
    const lines = err.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /sandcastle-issue-12-implement-12-1\.log:1:\d+ MY_HOOK/.test(l))).toBe(true);
    for (const l of lines) expect(l).not.toContain("https://hooks.example.com/RePoRtFaKe123456");
    expect(existsSync(outDir(root))).toBe(false);
  });

  it("事件 reason 含原值、日志干净：报告照常生成、HTML 里被替换、末尾有扫描结果一节（键名 / 文件数 / 结论 / 两条说明）且不含值（验收标准 1、2）", async () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    saveEvents(root, [ev({ issue: "12", delivery: d, attempt: 1, reason: `token ${TOKEN} 泄了` })]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await report([], root, { loadProject: noConfig, secrets: [{ key: "FAKE_TOKEN", value: TOKEN }] });
    expect(process.exitCode ?? 0).toBe(0);
    const html = readFileSync(join(outDir(root), "all.html"), "utf8");
    expect(html).toContain("token *** 泄了");
    expect(html).toContain("凭据扫描结果");
    expect(html).toContain("FAKE_TOKEN");
    expect(html).toContain("扫描的文件");
    expect(html).toContain("未发现已知凭据的原值");
    expect(html).toContain("截图不做 OCR");
    expect(html).toContain("临时 token");
    expect(html).not.toContain(TOKEN);
  });

  it("英文文案：扫描结果一节按 termLanguage 输出英文（验收标准 3）", async () => {
    setTermLanguage("en", {});
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    vi.spyOn(console, "log").mockImplementation(() => {});
    await report(["12"], root, { loadProject: noConfig, secrets: [{ key: "FAKE_TOKEN", value: TOKEN }] });
    const html = readFileSync(join(outDir(root), "12.html"), "utf8");
    expect(html).toContain("Credential scan");
    expect(html).toContain("Screenshots get no OCR");
    expect(html).toContain("freshly minted tokens");
    expect(html).not.toContain(TOKEN);
  });
});

describe("report 接 S3 镜像补下载（S12a-3，#338）", () => {
  /** 配了 S3 镜像的注入（bucket 有用，prefix / region 这里不带）。 / Injections with the S3 mirror configured (only bucket matters here; no prefix / region). */
  const withS3 = (run?: (cmd: string, args: string[]) => { ok: boolean; out: string }) => ({
    loadProject: async () => ({ artifacts: { s3: { bucket: "b" } } }),
    ...(run === undefined ? {} : { run }),
  });
  /** 假 runner：ls 返回一行清单 key，sync 把造好的远端目录拷回本地。 / A fake runner: ls answers one manifest key line, sync copies the crafted remote directory back. */
  const fakeRunner = (dir: string, remote: string, issue: string, delivery: string, lsOut: string, syncResult: { ok: boolean; out: string } = { ok: true, out: "" }) => {
    const calls: [string, string[]][] = [];
    return {
      calls,
      run: (_cmd: string, args: string[]): { ok: boolean; out: string } => {
        calls.push(["aws", args]);
        if (args[1] === "ls") return { ok: true, out: lsOut };
        // ensureLocal 先 mkdir 了空目录，删掉再整体拷，免得远端变成它的子目录。 / ensureLocal has mkdir'd an empty directory; remove it and copy as a whole so the remote doesn't land inside it.
        rmSync(dir, { recursive: true, force: true });
        cpSync(remote, dir, { recursive: true });
        return syncResult;
      },
    };
  };

  it("不连 forge：report.ts 不静态 import profile.ts——只能经 ops.ts 的 s3ConfigOf 动态读（类型引入放过）（验收标准 3）", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/report.ts", import.meta.url)), "utf8");
    expect(src).not.toMatch(/^import (?!type\b)[^;]*from "\.\/profile\.ts"/m);
  });

  it("配了 artifacts.s3、本地没有某交付时先从镜像补下载，报告出现该交付且清单校验通过（验收标准 1）", async () => {
    const root = tmp();
    const issue = "12";
    const d = "12-20261129040506";
    const dir = localArtifactStore(root).dir(issue, d, 1);
    // 「远端」副本先拷走，本地删掉模拟换主机后的缺失。 / The "remote" copy is taken first, the local directory removed to simulate the loss after a host switch.
    const remote = join(root, "remote");
    stockAttempt(root, issue, d, 1);
    cpSync(dir, remote, { recursive: true });
    rmSync(dir, { recursive: true });
    const { calls, run } = fakeRunner(dir, remote, issue, d, `2026-11-30 03:00:09        123 ${issue}/${d}/1/manifest.json\n`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await report([issue], root, withS3(run));
    // 先列前缀（带议题号收窄）再下载，下载参数是目录对应的 S3 地址（尾斜杠留住）。 / List the prefix (narrowed to the issue) first, then download to the directory's S3 address (trailing slash kept).
    expect(calls).toEqual([
      ["aws", ["s3", "ls", `s3://b/${issue}/`, "--recursive"]],
      ["aws", ["s3", "sync", `s3://b/${issue}/${d}/1/`, dir]],
    ]);
    expect(warn).not.toHaveBeenCalled();
    const html = readFileSync(join(outDir(root), "12.html"), "utf8");
    expect(html).toContain(d);
    expect(html).toContain("✓");
    expect(html).toContain("校验通过");
    expect(existsSync(join(dir, "manifest.json"))).toBe(true);
  });

  it("下载失败只告警：新建目录被清掉，报告照常生成，HTML 与不配 s3 时一致（验收标准 1）", async () => {
    const root = tmp();
    const d1 = "12-20261129040506";
    stockAttempt(root, "12", d1, 1);
    saveState(root, state("12", d1, 1));
    // S3 上另有一个本地没有的交付，sync 失败。 / S3 holds another delivery the tree lacks, and its sync fails.
    const d2 = "12-20261129040600";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await report(["12"], root, withS3((_cmd, args) => (args[1] === "ls" ? { ok: true, out: `2026-11-30 03:00:09        123 12/${d2}/1/manifest.json\n` } : { ok: false, out: "download failed: AccessDenied" })));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join("\n")).toContain("下载失败");
    const withFailure = readFileSync(join(outDir(root), "12.html"), "utf8");
    expect(withFailure).toContain(d1);
    expect(withFailure).not.toContain(d2);
    // 失败的下载按缺失算（新建的目录被清掉），其余结果与不配 s3 完全一致（耗时文案可能差一个刻度，剥掉再比）。
    // A failed download counts as missing (its created directory is cleaned), everything else identical to running
    // without s3 (the age text may straddle a tick; stripped before comparing).
    rmSync(join(outDir(root), "12.html"));
    await report(["12"], root, { loadProject: noConfig });
    expect(withoutAge(readFileSync(join(outDir(root), "12.html"), "utf8"))).toBe(withoutAge(withFailure));
  });

  it("列 S3 失败只告警：不下载，报告照常生成，HTML 与不配 s3 时一致（验收标准 1）", async () => {
    const root = tmp();
    const d1 = "12-20261129040506";
    stockAttempt(root, "12", d1, 1);
    saveState(root, state("12", d1, 1));
    const calls: string[][] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await report(["12"], root, withS3((_cmd, args) => {
      calls.push(args);
      return args[1] === "ls" ? { ok: false, out: "An error occurred (AccessDenied)" } : { ok: true, out: "" };
    }));
    expect(warn).toHaveBeenCalledTimes(1);
    // 只列了一次前缀，列失败就没有可下载的尝试，不跑 sync。 / Only the one prefix listing; with it failed there is nothing to download, so no sync.
    expect(calls).toEqual([["s3", "ls", "s3://b/12/", "--recursive"]]);
    const withFailure = readFileSync(join(outDir(root), "12.html"), "utf8");
    expect(withFailure).toContain(d1);
    // 与不配 s3 完全一致（耗时文案剥掉再比）。 / Identical to running without s3 (age text stripped before comparing).
    rmSync(join(outDir(root), "12.html"));
    await report(["12"], root, { loadProject: noConfig });
    expect(withoutAge(readFileSync(join(outDir(root), "12.html"), "utf8"))).toBe(withoutAge(withFailure));
  });

  it("不配 s3 或读不到项目配置：runner 一次都不跑，输出与写出的文件和从前一致（验收标准 2）", async () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    const run = vi.fn(() => ({ ok: true, out: "" }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // 配置读到了但没配 artifacts.s3：不跑 aws。 / The config reads fine but artifacts.s3 is unset: no aws.
    await report(["12"], root, { loadProject: async () => ({}), run });
    expect(run).not.toHaveBeenCalled();
    const withoutS3 = readFileSync(join(outDir(root), "12.html"), "utf8");
    // 配置读不到（loadProject 抛错）：跳过补下载、不告警，结果一样。 / The config is unreadable (loadProject throws): the backfill is skipped, no warning, same result.
    rmSync(join(outDir(root), "12.html"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await report(["12"], root, { loadProject: noConfig, run });
    expect(run).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(2);
    expect(withoutAge(readFileSync(join(outDir(root), "12.html"), "utf8"))).toBe(withoutAge(withoutS3));
  });
});
