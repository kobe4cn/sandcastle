// 静态报告（S11b，#287）：renderReport 把 #286 的产物索引渲染成一份本地 HTML（票 → 交付 → 尝试、失败事件表、
// 截图相对路径引用、日志链接），report 命令解析票号、空数据不写文件、结束时打印报告路径。
// 数据文本全部转义，越出 root 的绝对路径不渲染成 href / src。
// The static report (S11b, #287): renderReport turns #286's delivery index into one local HTML (issue → delivery →
// attempt, the failure-event table, screenshots referenced by relative path, log links), and the report command
// parses the issue number, writes nothing when there's no data and prints the report path when done.
// All data text is escaped, and an absolute path escaping root never becomes an href / src.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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

/** 把当前交付状态写进 deliveries/<票>.json。 / Write the current delivery state to deliveries/<issue>.json. */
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
    // 票级状态只描述最近一次交付。 / The ticket-level state describes only the latest delivery.
    expect(html).toContain(d2);
    expect(html).toContain("gate");
    // 尝试：清单校验通过与失败两份结论都展示。 / Attempts: both the passing and failing manifest verdicts show.
    expect(html).toContain("sha256 mismatch: shots/01-login.png");
    // 失败事件表：类别、原因、证据、退出码。 / The failure-event table: class, reason, evidence, exit code.
    expect(html).toContain("tests failed");
    expect(html).toContain("transient");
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
  it("带票号写 <票号>.html、不带写 all.html，打印报告路径、退出码 0（验收标准 1）", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    report(["12"], root);
    expect(existsSync(join(outDir(root), "12.html"))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
    report([], root);
    expect(existsSync(join(outDir(root), "all.html"))).toBe(true);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain("all.html");
  });

  it("事件行的可选字段类型不对（exitCode 是 <script> 字符串、evidence 是数字）：整行跳过，不抛错、退出码不是 1、HTML 里没有 <script>（验收标准 2）", () => {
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
    expect(() => report([], root)).not.toThrow();
    expect(process.exitCode ?? 0).not.toBe(1);
    const html = readFileSync(join(outDir(root), "all.html"), "utf8");
    expect(html).not.toContain("<script>");
    expect(html).toContain("good line");
  });

  it("票号不是数字：报错、退出码 1、不写文件（验收标准 1）", () => {
    const root = tmp();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    report(["abc"], root);
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("票号");
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(outDir(root))).toBe(false);
  });

  it("空 root：打印提示、退出码 0、不写文件（验收标准 1）", () => {
    const root = tmp();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    report([], root);
    expect(process.exitCode ?? 0).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).toContain("没有");
    expect(existsSync(outDir(root))).toBe(false);
  });

  it("英文提示：非数字票号和空数据都按 termLanguage 输出（验收标准 3）", () => {
    setTermLanguage("en", {});
    const root = tmp();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    report(["abc"], root);
    expect(String(err.mock.calls[0]?.[0])).toContain("digits");
    report([], root);
    expect(String(log.mock.calls[0]?.[0])).toContain("No local data to report");
  });

  it("会话日志里有已知凭据的原值：逐处报「文件:行:列 键名」、退出码 1、不写报告文件，输出不含值（验收标准 1）", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    file(root, join(".sandcastle", "logs", "sandcastle-issue-12-implement-12-1.log"), `token ${TOKEN} 泄了`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    report(["12"], root, { secrets: [{ key: "FAKE_TOKEN", value: TOKEN }] });
    expect(process.exitCode).toBe(1);
    const lines = err.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /sandcastle-issue-12-implement-12-1\.log:1:\d+ FAKE_TOKEN/.test(l))).toBe(true);
    for (const l of lines) expect(l).not.toContain(TOKEN);
    expect(existsSync(outDir(root))).toBe(false);
  });

  it("事件 reason 含原值、日志干净：报告照常生成、HTML 里被替换、末尾有扫描结果一节（键名 / 文件数 / 结论 / 两条说明）且不含值（验收标准 1、2）", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    saveEvents(root, [ev({ issue: "12", delivery: d, attempt: 1, reason: `token ${TOKEN} 泄了` })]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    report([], root, { secrets: [{ key: "FAKE_TOKEN", value: TOKEN }] });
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

  it("英文文案：扫描结果一节按 termLanguage 输出英文（验收标准 3）", () => {
    setTermLanguage("en", {});
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    vi.spyOn(console, "log").mockImplementation(() => {});
    report(["12"], root, { secrets: [{ key: "FAKE_TOKEN", value: TOKEN }] });
    const html = readFileSync(join(outDir(root), "12.html"), "utf8");
    expect(html).toContain("Credential scan");
    expect(html).toContain("Screenshots get no OCR");
    expect(html).toContain("freshly minted tokens");
    expect(html).not.toContain(TOKEN);
  });
});
