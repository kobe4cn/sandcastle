// 报告的凭据扫描（S11c，#288）：knownSecrets 汇集已知凭据的原值（键名 ∪ Claude 键 + webhook，短值跳过），
// knownNotifySecrets 认全部通知目标的键（#1043，键经 readNotifyUrl 从 root 的 .env 读、照各自变量名报），
// scanText 报行 / 列 / 键名，scanReport 在写文件前扫 HTML（原值与转义后的值）和被链接的文本文件；
// 一切输出只有键名，没有值。
// The report's credential scan (S11c, #288): knownSecrets gathers the known credential values (the key names ∪ the
// Claude keys + the webhook, short values skipped), knownNotifySecrets recognizes every push target's key (#1043, each
// key read through readNotifyUrl from root's .env and reported under its own name), scanText reports line / col / key,
// and scanReport checks the HTML (raw and escaped values) plus the linked text files before anything is written; every
// output carries key names only, never values.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_CREDENTIALS } from "../src/models.ts";
import { resetSecretsForTest } from "../src/redact.ts";
import { escapeHtml } from "../src/report.ts";
import { knownNotifySecrets, knownSecrets, scanReport, scanText } from "../src/report-scan.ts";

const TOKEN = "sk-test-FAKE-0123456789";
const OTHER = "ghp-FAKE-abcdefgh1234";

/** 临时项目根，用完删（knownNotifySecrets 从这里读 .sandcastle/.env）。 / A temp project root, removed when done (knownNotifySecrets reads .sandcastle/.env from here). */
const dirs: string[] = [];

beforeEach(resetSecretsForTest);
afterEach(() => {
  resetSecretsForTest();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("scanText", () => {
  it("命中给出正确的行 / 列 / 键名：第一行与第二行都有，同值多键各报一条", () => {
    const text = `ok ${TOKEN}\nagain ${TOKEN} tail`;
    const hits = scanText(text, [
      { key: "A_TOKEN", value: TOKEN },
      { key: "B_TOKEN", value: TOKEN },
    ]);
    expect(hits).toEqual([
      { line: 1, col: 4, key: "A_TOKEN" },
      { line: 1, col: 4, key: "B_TOKEN" },
      { line: 2, col: 7, key: "A_TOKEN" },
      { line: 2, col: 7, key: "B_TOKEN" },
    ]);
  });
});

describe("knownSecrets", () => {
  it("少于 8 个字符的值跳过", () => {
    expect(knownSecrets({ SHORT: "abc1234", LONG: OTHER }, ["SHORT", "LONG"])).toEqual([{ key: "LONG", value: OTHER }]);
  });

  it("注入 env + keys + webhook：能取到 webhook 和 Claude 凭据，没有值的键不出现、按 key 排序", () => {
    const env: Record<string, string> = { [CLAUDE_CREDENTIALS[0]]: TOKEN, EMPTY: "" };
    const secrets = knownSecrets(env, ["EMPTY", "MISSING", CLAUDE_CREDENTIALS[0]], "https://hooks.example/hook-FAKE-0123456789");
    expect(secrets).toEqual([
      { key: CLAUDE_CREDENTIALS[0], value: TOKEN },
      { key: "SANDPIPE_NOTIFY_WEBHOOK", value: "https://hooks.example/hook-FAKE-0123456789" },
    ]);
  });
});

describe("knownNotifySecrets（#1043）", () => {
  it("keys 的每个键从 root 的 .sandcastle/.env 读值、照各自变量名报；没值的键不出现", () => {
    const root = mkdtempSync(join(tmpdir(), "sc-scan-"));
    dirs.push(root);
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", ".env"), `MY_HOOK=https://hooks.example/scanFaKe123456\n`);
    const secrets = knownNotifySecrets(root, ["MY_HOOK", "ABSENT_HOOK"]).filter((s) => s.key === "MY_HOOK" || s.key === "ABSENT_HOOK");
    expect(secrets).toEqual([{ key: "MY_HOOK", value: "https://hooks.example/scanFaKe123456" }]);
  });
});

describe("scanReport", () => {
  it("HTML 里被转义过的值（含 & 或 <）也能命中；不含转义字符的值只报一次", () => {
    const value = "p@ss<FAKE&1234";
    const escaped = scanReport(`<p>${escapeHtml(value)}</p>`, [], [{ key: "K", value }]);
    expect(escaped.hits).toEqual([{ file: "<report>", line: 1, col: 4, key: "K" }]);
    const plain = scanReport(`<p>${TOKEN}</p>`, [], [{ key: "T", value: TOKEN }]);
    expect(plain.hits).toEqual([{ file: "<report>", line: 1, col: 4, key: "T" }]);
  });

  it("注入 readFile：被链接文件命中、读不了的跳过不抛；ScanSummary 序列化后不含凭据值", () => {
    const read = (p: string): string => {
      if (p === "/a/x.log") return `line1\nhas ${TOKEN}\n`;
      throw new Error("unreadable");
    };
    const scan = scanReport("<p>ok</p>", ["/a/x.log", "/a/missing.json"], [{ key: "T", value: TOKEN }], read);
    expect(scan.hits).toEqual([{ file: "/a/x.log", line: 2, col: 5, key: "T" }]);
    expect(scan.files).toBe(2);
    expect(scan.keys).toEqual(["T"]);
    expect(JSON.stringify(scan)).not.toContain(TOKEN);
  });
});
