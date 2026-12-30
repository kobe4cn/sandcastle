// 报告的凭据扫描（S11c，#288，父议题 #214 的决定 3A）：`sandpipe report` 写文件前的兜底。报告的内嵌文本先脱敏
// （report.ts 的 text() 过 redactSecrets / redactKnown），扫描再拦两类漏网——被链接文件里的原值（日志、RESULT.md
// 等不在 HTML 里）和脱敏没覆盖的文本（href / src 是路径、不过脱敏）。HTML 里的值经过 escapeHtml，原值含
// & < > " ' 时直接扫原值会漏，所以 HTML 原值和转义后的值各扫一遍。只改报告模块：不动 collectBrowserCheck 的
// 落盘、不碰清单 sha256 证据链（ADR 0005）。已知原值三处来源：credentialUniverse() 列的键（.sandcastle/.env
// 有值的键 + 两个 Claude 键）、CLAUDE_CREDENTIALS、通知目标的键——knownNotifySecrets 认全部目标的键
// （notifyEnvKeys(project.notify)，#1043：每个键经 readNotifyUrl 读 .env 或宿主机同名变量、键名照各自变量名报，
// 读不到项目配置时由调用方退回默认键 SANDPIPE_NOTIFY_WEBHOOK）；agentApp 现签的临时 token 离线
// 拿不到，不在来源里。少于 8 个字符的值跳过（与 redact.ts 的阈值一致）。终端、报告、ScanSummary 里只出现
// 键名，不出现值。
// The report's credential scan (S11c, #288, parent #214's decision 3A): the backstop before `sandpipe report` writes
// anything. The report's embedded text is redacted first (report.ts's text() through redactSecrets / redactKnown); the
// scan then catches the two leaks — raw values inside the linked files (logs, RESULT.md and the rest that never enter
// the HTML) and text redaction doesn't cover (href / src are paths and skip redaction). Values in the HTML have been
// through escapeHtml, so scanning the raw value alone misses ones containing & < > " '; the HTML is therefore scanned
// with both the raw and the escaped value. This touches the report module only: collectBrowserCheck's persistence is
// untouched and neither is the manifest sha256 evidence chain (ADR 0005). Known values come from three places: the keys
// credentialUniverse() lists (the valued keys of .sandcastle/.env + the two Claude keys), CLAUDE_CREDENTIALS, and the
// push targets' keys — knownNotifySecrets recognizes every target's key (notifyEnvKeys(project.notify), #1043: each key
// reads its value through readNotifyUrl from .env or the same-named host variable and reports under its own name, with
// the caller falling back to the default key SANDPIPE_NOTIFY_WEBHOOK when no project config is readable); the agentApp's
// freshly minted tokens are unavailable offline and aren't a source. Values under 8 characters are skipped (the same
// threshold as redact.ts). Only key names ever reach the terminal, the report or a ScanSummary — never values.
import { readFileSync } from "node:fs";
import { CLAUDE_CREDENTIALS, credentialUniverse, sandcastleEnv } from "./models.ts";
import { readNotifyUrl } from "./notify.ts";
import { MIN_SECRET_LEN } from "./redact.ts";
import { escapeHtml } from "./report.ts";

/** 一个已知凭据：键名加原值（值只进扫描，不进任何输出）。 / One known credential: key name plus raw value (the value goes into the scan only, never into output). */
export type Secret = { key: string; value: string };

/** 一处命中：位置加键名——没有值，序列化也带不出值。 / One hit: position plus key name — no value, so serialization can't leak one either. */
export type ScanHit = { file: string; line: number; col: number; key: string };

/** 扫描结果：键名清单、实际扫了的文件数和全部命中。 / The scan outcome: the key names, the files actually scanned and every hit. */
export type ScanSummary = { keys: string[]; files: number; hits: ScanHit[] };

/**
 * 汇集已知凭据的原值：keys ∪ CLAUDE_CREDENTIALS 里在 env 有值的项，加上有值时的 webhook（键名固定
 * SANDPIPE_NOTIFY_WEBHOOK）；少于 8 个字符的值跳过；按 key 排序。纯函数。
 * Gathers the known credential values: the entries of keys ∪ CLAUDE_CREDENTIALS valued in env, plus the webhook when
 * it has one (the key fixed as SANDPIPE_NOTIFY_WEBHOOK); values under 8 characters are skipped; sorted by key. Pure.
 */
export function knownSecrets(env: Record<string, string>, keys: readonly string[], webhook?: string): Secret[] {
  const out = new Map<string, string>();
  for (const k of [...keys, ...CLAUDE_CREDENTIALS]) {
    const value = env[k];
    if (value) out.set(k, value);
  }
  if (webhook) out.set("SANDPIPE_NOTIFY_WEBHOOK", webhook);
  return [...out]
    .filter(([, value]) => value.length >= MIN_SECRET_LEN)
    .map(([key, value]) => ({ key, value }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

/**
 * 已知凭据并认全部通知目标的键（#1043）：keys 的每个键经 readNotifyUrl 读值（.sandcastle/.env 优先、退宿主机同名
 * 变量），键名照各自的变量名报、不再都折进 SANDPIPE_NOTIFY_WEBHOOK；env 与 sandcastleEnv() 合并后一起查（同一键
 * 两处读到的值相同，不重复）。keys 由调用方按 notifyEnvKeys(project.notify) 给，读不到项目配置时给
 * ["SANDPIPE_NOTIFY_WEBHOOK"]。root 是读 .sandcastle/.env 的项目根。env 可选：再并入一份按 root 读出的环境
 * （工厂总览 #1321 传 sandcastleEnvAt(root, {})——项目自己的 .sandcastle/.env 凭据键），键名与值一起进查值集合，
 * 同名键 env 的值优先（控制台进程自己的同名值由服务端整串 redact 兜底）。pathEnv 可选：只决定 readNotifyUrl
 * 找哪份 .env（缺省 process.env，即跟进程的 SANDCASTLE_PROJECT_DIR）；工厂总览传 `{}`，通知键按
 * `<root>/.sandcastle/.env` 读，不受控制台进程 SANDCASTLE_PROJECT_DIR 影响。report（sandpipe report）和控制台
 * 脱敏（console/redact.ts）共用这一份组装。
 * Known credentials extended to recognize every push target's key (#1043): each key in keys reads its value through
 * readNotifyUrl (.sandcastle/.env first, falling back to the same-named host variable) and reports under its own
 * variable name instead of folding into SANDPIPE_NOTIFY_WEBHOOK; env merges with sandcastleEnv() for the lookup (the
 * same key reads the same value in both places, no duplication). The caller passes keys from
 * notifyEnvKeys(project.notify), or ["SANDPIPE_NOTIFY_WEBHOOK"] when no project config is readable. root is the project
 * root whose .sandcastle/.env is read. env is optional: one more per-root environment merged in (the factory overview
 * #1321 passes sandcastleEnvAt(root, {}) — the project's own .sandcastle/.env credential keys), its key names and
 * values joining the lookup, with env's value winning on a shared name (the console process's same-named value is
 * covered by the server's whole-body redact). pathEnv is optional and only decides which .env readNotifyUrl finds
 * (defaulting to process.env, i.e. following the process's SANDCASTLE_PROJECT_DIR); the factory overview passes `{}`
 * so notify keys are read from `<root>/.sandcastle/.env`, unaffected by the console process's
 * SANDCASTLE_PROJECT_DIR. Shared by report (sandpipe report) and the console's redaction
 * (console/redact.ts).
 */
export function knownNotifySecrets(
  root: string,
  keys: readonly string[],
  env?: Record<string, string>,
  pathEnv: NodeJS.ProcessEnv = process.env,
): Secret[] {
  return knownSecrets(
    {
      ...sandcastleEnv(),
      ...env,
      ...Object.fromEntries(
        keys.flatMap((k): [string, string][] => {
          const v = readNotifyUrl(k, root, pathEnv);
          return v === undefined ? [] : [[k, v]];
        }),
      ),
    },
    [...credentialUniverse(), ...Object.keys(env ?? {}), ...keys],
  );
}

/**
 * 扫一段文本：每个原值的每处出现都报，行、列从 1 起，列按 JS 字符串下标（UTF-16）算；同一个值对应多个键时
 * 每个键各报一条。命中按行、列、键名排序。纯函数。
 * Scans one text: every occurrence of every value is reported, lines and columns counting from 1 with the column by
 * the JS string index (UTF-16); a value shared by several keys reports one hit per key. Hits sort by line, col, key.
 * Pure.
 */
export function scanText(text: string, secrets: readonly Secret[]): { line: number; col: number; key: string }[] {
  const hits: { line: number; col: number; key: string }[] = [];
  for (const secret of secrets) {
    if (secret.value === "") continue;
    let at = text.indexOf(secret.value);
    while (at !== -1) {
      const before = text.slice(0, at);
      hits.push({ line: before.split("\n").length, col: at - (before.lastIndexOf("\n") + 1) + 1, key: secret.key });
      at = text.indexOf(secret.value, at + secret.value.length);
    }
  }
  return hits.sort((a, b) => a.line - b.line || a.col - b.col || (a.key < b.key ? -1 : 1));
}

/**
 * 扫报告：HTML 用原值和 escapeHtml(原值) 各扫一遍（file 记成 <report>），两遍的同一处命中只报一次；被链接的
 * 文件逐个读、逐个扫（只扫原值——文件内容没过 escapeHtml），读不了的跳过不抛。files 计 HTML 加实际扫了的文件
 * 数；keys 是键名去重排序。产物目录链接是目录、截图是二进制，调用方靠扩展名把它们挡在 files 外。
 * Scans the report: the HTML with both the raw and the escapeHtml(value) forms (its file recorded as <report>), one
 * hit shared by the two passes reported once; the linked files are read and scanned one by one (raw values only —
 * file content never went through escapeHtml), unreadable ones skipped without throwing. files counts the HTML plus
 * the files actually scanned; keys is the deduped, sorted key names. Artifact-directory links are directories and
 * screenshots are binary, so the caller keeps them out of files by extension.
 */
export function scanReport(
  html: string,
  files: readonly string[],
  secrets: readonly Secret[],
  readFile: (p: string) => string = (p) => readFileSync(p, "utf8"),
): ScanSummary {
  const escaped = secrets.map((s) => ({ ...s, value: escapeHtml(s.value) }));
  const seen = new Set<string>();
  const hits: ScanHit[] = [];
  const push = (file: string, hit: { line: number; col: number; key: string }): void => {
    const id = `${file}\n${hit.line}\n${hit.col}\n${hit.key}`;
    if (seen.has(id)) return;
    seen.add(id);
    hits.push({ file, ...hit });
  };
  for (const hit of scanText(html, secrets)) push("<report>", hit);
  for (const hit of scanText(html, escaped)) push("<report>", hit);
  let scanned = 1;
  for (const file of files) {
    let text: string;
    try {
      text = readFile(file);
    } catch {
      continue;
    }
    scanned++;
    for (const hit of scanText(text, secrets)) push(file, hit);
  }
  return { keys: [...new Set(secrets.map((s) => s.key))].sort(), files: scanned, hits };
}
