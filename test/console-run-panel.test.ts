// 控制台运行状态面板：快照带在跑的交付（议题号、交付 ID、阶段、开始时间、门槛日志尾部、控制器写的槽位状态）、
// 日志尾部脱敏、坏状态文件跳过、尾部截断与最新一份选取、页面含面板骨架。
// The console's run panel: the snapshot carries running deliveries (issue, delivery, phase, startedAt, gate log
// tail, the controller-written slot state), the tail is redacted, broken state files are skipped, the tail
// truncates and the latest log wins, and the page carries the panel skeleton.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consolePage } from "../src/console/page.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { consoleSnapshot } from "../src/console/snapshot.ts";
import { gateTail, isStaleRecord, latestGateLog, latestIssueLog, runningDeliveries, stripOwner, type RunningDelivery } from "../src/console/run-panel.ts";
import { DELIVERIES_DIR, saveDeliveryState, type DeliveryState } from "../src/delivery-state.ts";
import { resetSecretsForTest } from "../src/redact.ts";

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-run-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  resetSecretsForTest();
});

/** 一条最小交付状态（只写面板要用的字段，其余按空补齐）。 / One minimal delivery state (only the fields the panel reads; the rest pad to empty). */
const seeded = (root: string, over: Partial<DeliveryState> & Pick<DeliveryState, "issue" | "delivery" | "phase">): DeliveryState => ({
  repo: root,
  attempt: 1,
  phaseResult: "running",
  attempts: 1,
  baseSha: "b".repeat(40),
  headSha: "a".repeat(40),
  ...over,
});

/** 写一份门槛日志（末尾补换行，与真实写入口径一致）。 / Write one gate log (a trailing newline, matching the real writer). */
const writeGateLog = (root: string, name: string, body: string): void => {
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, ".sandcastle/logs", name), `${body}\n`);
};

describe("runningDeliveries", () => {
  it("在跑的议题列出来（按议题号排序），ended / 已合并的不出现，坏状态文件跳过不抛错", () => {
    const root = tempDir();
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080001", phase: "implement" }));
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223080000", phase: "gate" }));
    saveDeliveryState(root, seeded(root, { issue: "14", delivery: "14-20261223080002", phase: "ended" }));
    saveDeliveryState(root, seeded(root, { issue: "15", delivery: "15-20261223080003", phase: "review", pr: { id: "15", state: "merged" } }));
    mkdirSync(join(root, DELIVERIES_DIR), { recursive: true });
    writeFileSync(join(root, DELIVERIES_DIR, "16.json"), "{ 坏的 JSON");
    const running = runningDeliveries(root);
    expect(running.map((r) => [r.issue, r.phase])).toEqual([
      ["12", "gate"],
      ["13", "implement"],
    ]);
  });

  it("startedAt 由交付 ID 尾部 UTC 时间戳转 ISO，老格式解析不出给 null", () => {
    const root = tempDir();
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261130120000", phase: "implement" }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-old", phase: "implement" }));
    expect(runningDeliveries(root).map((r) => r.startedAt)).toEqual(["2026-11-30T12:00:00.000Z", null]);
  });

  it("resource.owner 供服务端判遗留（#1161）：带 resource 的带出来，没带的缺 owner（不进输出 RunningDelivery）", () => {
    const root = tempDir();
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223080000", phase: "gate", resource: { providerId: "podman", owner: "here:222:999", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080001", phase: "implement" }));
    const [twelve, thirteen] = runningDeliveries(root);
    expect(twelve?.owner).toBe("here:222:999");
    expect(thirteen?.owner).toBeUndefined();
    // stripOwner 剥掉 owner：少剥（owner 还在）或返回里混进别的键都会被这里抓住——输出的 RunningDelivery 不含 owner 原串。 / stripOwner strips owner: under-stripping (owner still there) or any extra key trips this — the output RunningDelivery never carries the raw owner string.
    expect(stripOwner(twelve!)).toEqual({ issue: "12", delivery: "12-20261223080000", phase: "gate", startedAt: "2026-12-23T08:00:00.000Z", gateTail: [], slotState: null });
  });
});

describe("isStaleRecord", () => {
  // 一条最小在跑记录：只带判定要用的 startedAt。 / One minimal running record: only the startedAt the judgment reads.
  const rec = (issue: string, startedAt: string | null): RunningDelivery => ({ issue, delivery: `${issue}-20261221070000`, phase: "gate", startedAt, gateTail: [], slotState: null });
  const now = Date.parse("2026-12-23T08:00:00.000Z");
  // 有效租约（holder 是 here:333:111）与它的注入探测。 / A valid lease (holder here:333:111) and its injected probes.
  const lease = { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" };
  const deps = { alive: () => true, procStart: () => "111", hostname: () => "here" };

  it("没有租约且开始时间超过 24 小时：遗留 old（#1138 的 24 小时规则不变）", () => {
    expect(isStaleRecord(rec("12", "2026-12-21T07:00:00.000Z"), undefined, null, now)).toBe("old");
    expect(isStaleRecord(rec("12", "2026-12-22T07:00:01.000Z"), undefined, null, now)).toBe("old");
  });

  it("没有租约但开始时间没超过 24 小时：不算遗留（恰好 24 小时也在内）", () => {
    expect(isStaleRecord(rec("12", "2026-12-23T07:00:00.000Z"), undefined, null, now)).toBeNull();
    // 恰好整 24 小时（nowMs − startedAt == 阈值）按「超过」的字面不算。 / Exactly 24 hours (nowMs − startedAt == the threshold) is not "past" it, by the word.
    expect(isStaleRecord(rec("12", "2026-12-22T08:00:00.000Z"), undefined, null, now)).toBeNull();
  });

  it("有效租约下 owner 是别的控制器：遗留 restarted，记录多老都判（#1161，ADR 0014）", () => {
    expect(isStaleRecord(rec("12", "2026-12-01T07:00:00.000Z"), "here:222:999", lease, now, deps)).toBe("restarted");
    expect(isStaleRecord(rec("12", "2026-12-23T07:59:00.000Z"), "here:222:999", lease, now, deps)).toBe("restarted");
  });

  it("有效租约下 owner 缺失（没有 resource 字段的老记录）：也算 restarted", () => {
    expect(isStaleRecord(rec("12", "2026-12-23T07:59:00.000Z"), undefined, lease, now, deps)).toBe("restarted");
  });

  it("有效租约下 owner 就是当前持有者：再老的记录也照旧算在跑（null）", () => {
    expect(isStaleRecord(rec("12", "2026-12-01T07:00:00.000Z"), "here:333:111", lease, now, deps)).toBeNull();
  });

  it("租约失效（同机 pid 死了）时 owner 不同不算 restarted：退回 #1138 的 24 小时规则，两条判定不合并", () => {
    const down = { alive: () => false, procStart: () => "111", hostname: () => "here" };
    expect(isStaleRecord(rec("12", "2026-12-23T07:59:00.000Z"), "here:222:999", lease, now, down)).toBeNull();
    expect(isStaleRecord(rec("12", "2026-12-21T07:00:00.000Z"), "here:222:999", lease, now, down)).toBe("old");
  });

  it("startedAt 解析不出（老格式交付 ID）：不判遗留", () => {
    expect(isStaleRecord(rec("12", null), undefined, null, now)).toBeNull();
  });
});

describe("latestGateLog", () => {
  it("取最新一份（按 mtime，不是文件名字典序）gate-<议题号>-*.log，带 mtime；没有日志为 null", () => {
    const root = tempDir();
    writeGateLog(root, "gate-12-20261222-080000.log", "older name");
    writeGateLog(root, "gate-12-20261223-080000.log", "newer content");
    // 字典序更靠前的旧文件 mtime 更晚：按 mtime 取，拿到的应是 old 命名的那份。 / The older-named file has the later mtime: picking by mtime takes the "old"-named one.
    utimesSync(join(root, ".sandcastle/logs", "gate-12-20261222-080000.log"), new Date(2000), new Date(2000));
    const newest = new Date(Date.parse("2026-12-23T08:00:00.000Z"));
    utimesSync(join(root, ".sandcastle/logs", "gate-12-20261223-080000.log"), newest, newest);
    expect(latestGateLog(root, "12")).toBe("gate-12-20261223-080000.log");
    expect(latestGateLog(root, "99")).toBeNull();
  });

  it("gate-12- 不误中 gate-123- 的日志；目录不在为 null", () => {
    const root = tempDir();
    expect(latestGateLog(tempDir(), "12")).toBeNull();
    writeGateLog(root, "gate-123-20261223-080000.log", "belongs to 123");
    expect(latestGateLog(root, "12")).toBeNull();
  });

  // #1343：位置条展开用的最新会话 / prep / 门槛日志名。名字正则逐字照抄 timeline.ts / log-tail.ts 的
  // issueLogRe，议题号先验形状再拼正则。 / #1343: the latest session / prep / gate log name for the slot bar's
  // expansion. The name regex copies timeline.ts / log-tail.ts's issueLogRe verbatim; the issue number's shape is
  // checked before the regex is built.
  it("latestIssueLog 取三类日志里 mtime 最新的一份（会话、prep、门槛一起比），没有候选为 null", () => {
    const root = tempDir();
    writeGateLog(root, "gate-12-20261223-080000.log", "gate");
    writeGateLog(root, "sandcastle-prep-base-prep-12.log", "prep");
    writeGateLog(root, "sandcastle-issue-12-implement-12-2.log", "session");
    // 门槛日志 mtime 最新（prep 与会话按默认落盘时刻、门槛拨到现在 + 90 秒）：拿门槛。mtime 相对 now 摆——
    // 写死日期会随时间流逝落到「过去」。 / The gate log holds the newest mtime (prep and session keep their write
    // instants, the gate nudged to now + 90s): the gate wins. mtimes are staged relative to now — a hard-coded
    // date would drift into the past as time passes.
    const newest = new Date(Date.now() + 90_000);
    utimesSync(join(root, ".sandcastle/logs", "gate-12-20261223-080000.log"), newest, newest);
    expect(latestIssueLog(root, "12")).toBe("gate-12-20261223-080000.log");
    // 会话日志反过来拨到最新：拿会话。 / The session log nudged newest instead: the session wins.
    const newer = new Date(Date.now() + 120_000);
    utimesSync(join(root, ".sandcastle/logs", "sandcastle-issue-12-implement-12-2.log"), newer, newer);
    expect(latestIssueLog(root, "12")).toBe("sandcastle-issue-12-implement-12-2.log");
    expect(latestIssueLog(root, "99")).toBeNull();
    expect(latestIssueLog(tempDir(), "12")).toBeNull();
  });

  it("latestIssueLog 的 12 不误中 123 的三类日志；非 1–9 位数字的议题号回 null（拼正则前先验形状）", () => {
    const root = tempDir();
    writeGateLog(root, "gate-123-20261223-080000.log", "gate of 123");
    writeGateLog(root, "sandcastle-prep-base-prep-123.log", "prep of 123");
    writeGateLog(root, "sandcastle-issue-123-implement-123-1.log", "session of 123");
    expect(latestIssueLog(root, "12")).toBeNull();
    expect(latestIssueLog(root, "0")).toBeNull();
    expect(latestIssueLog(root, "12x")).toBeNull();
    expect(latestIssueLog(root, "")).toBeNull();
    expect(latestIssueLog(root, "1".repeat(10))).toBeNull();
  });

  it("runningDeliveries 找到日志的记录带 sessionLog 键、没找到的不带该键（输出形状锁死）", () => {
    const root = tempDir();
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223080000", phase: "implement" }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080001", phase: "gate" }));
    writeGateLog(root, "sandcastle-issue-12-implement-12-2.log", "session of 12");
    const [twelve, thirteen] = runningDeliveries(root);
    expect(twelve?.sessionLog).toBe("sandcastle-issue-12-implement-12-2.log");
    expect(Object.hasOwn(thirteen!, "sessionLog")).toBe(false);
    // 没日志的记录照旧是原形状：sessionLog 不在输出里，toEqual 锁死。 / A log-less record keeps its old shape:
    // sessionLog absent from the output, locked by toEqual.
    expect(thirteen).toEqual({ issue: "13", delivery: "13-20261223080001", phase: "gate", startedAt: "2026-12-23T08:00:01.000Z", gateTail: [], slotState: null });
  });

  it("runningDeliveries 把状态文件里控制器写的 slotState 照带出来，没写的记 null（#1155 评审决定）", () => {
    const root = tempDir();
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223080000", phase: "gate", slotState: "gate-queued" }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080001", phase: "implement" }));
    saveDeliveryState(root, seeded(root, { issue: "14", delivery: "14-20261223080002", phase: "pr", slotState: "ci-waiting" }));
    const [twelve, thirteen, fourteen] = runningDeliveries(root);
    expect(twelve?.slotState).toBe("gate-queued");
    expect(thirteen?.slotState).toBeNull();
    expect(fourteen?.slotState).toBe("ci-waiting");
  });
});

describe("gateTail", () => {
  it("取最新一份（按 mtime，不是文件名字典序）gate-<议题号>-*.log 的末尾；没有日志为空数组", () => {
    const root = tempDir();
    // 字典序更靠前的旧文件 mtime 更晚：按 mtime 取，拿到的应是 old 命名的那份。 / The older-named file has the later mtime: picking by mtime takes the "old"-named one.
    writeGateLog(root, "gate-12-20261222-080000.log", "older name");
    writeGateLog(root, "gate-12-20261223-080000.log", "newer content");
    utimesSync(join(root, ".sandcastle/logs", "gate-12-20261222-080000.log"), new Date(2000), new Date(2000));
    expect(gateTail(root, "12")).toEqual(["newer content"]);
    expect(gateTail(root, "99")).toEqual([]);
  });

  it("gate-12- 不误读 gate-123- 的日志", () => {
    const root = tempDir();
    writeGateLog(root, "gate-123-20261223-080000.log", "belongs to 123");
    writeGateLog(root, "gate-12-20261223-080000.log", "belongs to 12");
    expect(gateTail(root, "12")).toEqual(["belongs to 12"]);
  });

  it("超过 200 行只留最后 200、超长行截到 2000 字符", () => {
    const root = tempDir();
    const long = "x".repeat(2100);
    const lines = [`HEAD ${long}`, ...Array.from({ length: 205 }, (_, i) => String(i).padStart(4, "0"))];
    writeGateLog(root, "gate-12-20261223-080000.log", lines.join("\n"));
    const tail = gateTail(root, "12");
    expect(tail).toHaveLength(200);
    expect(tail[0]).toBe("0005");
    expect(tail[199]).toBe("0204");
    // 超长行截到 2000 字符再加省略号，头部那行（被丢掉的前 6 行之外）不出现。 / A too-long line truncates to 2000 chars plus an ellipsis; the dropped head lines never show.
    expect(tail.every((l) => l.length <= 2001)).toBe(true);
    expect(tail.join("\n")).not.toContain("HEAD");
  });

  it("先脱敏再截断：秘密值跨在第 2000 个字符上时，前半段残片也不会明文出现", () => {
    const root = tempDir();
    const secret = "SECRETVAL1abcdefghij";
    writeGateLog(root, "gate-12-20261223-080000.log", `${"x".repeat(1990)}${secret} tail`);
    const redact = consoleRedactor(root, [{ key: "MY_TOKEN", value: secret }]);
    const [line] = gateTail(root, "12", redact);
    // 先截断的话第 2000 字符处只剩秘密值前 10 个字符，脱敏认不出残片。 / Truncating first would leave only the secret's first 10 chars at char 2000, a fragment redaction can't recognize.
    expect(line).not.toContain(secret.slice(0, 10));
    expect(line.endsWith("…") || line.includes("***")).toBe(true);
  });

  it("控制字符与双向控制符剥掉、\\t 保留：a\\tb‮c\\u0007d\\r 清洗后是 a\\tbcd（没传 redact 也照剥）", () => {
    const root = tempDir();
    writeGateLog(root, "gate-12-20261223-080000.log", "a\tb‮c\u0007d\r");
    expect(gateTail(root, "12")).toEqual(["a\tbcd"]);
  });

  it("超长行按码点截断：emoji 在截断边界上不被切半", () => {
    const root = tempDir();
    // 旧实现按 UTF-16 长度数、按 UTF-16 切，会把 emoji 劈成半截代理项。 / The old code counted and cut by UTF-16 units, splitting the emoji into a lone surrogate.
    writeGateLog(root, "gate-12-20261223-080000.log", `${"x".repeat(1999)}😀tail`);
    expect(gateTail(root, "12")).toEqual([`${"x".repeat(1999)}😀…`]);
  });

  it("超长与否按码点数判断：码点不超 2000 的宽字符行不加省略号", () => {
    const root = tempDir();
    // 1001 个 emoji：按码点数是 1001（不超长、原样返回），按 UTF-16 长度数是 2002——旧判断会误加省略号。
    // 1001 emoji: 1001 code points (within the cap, returned as-is) but 2002 UTF-16 units — the old length
    // check would wrongly append the ellipsis.
    writeGateLog(root, "gate-12-20261223-080000.log", "😀".repeat(1001));
    expect(gateTail(root, "12")).toEqual(["😀".repeat(1001)]);
  });
});

describe("consoleSnapshot.running", () => {
  it("两个在跑的议题各一份混入 .env 秘密值的门槛日志：阶段都对、秘密值替换成 ***（#683 验收标准）", () => {
    resetSecretsForTest();
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", ".env"), "MY_TOKEN=supersecret99value\n");
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223080000", phase: "gate" }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080001", phase: "implement" }));
    writeGateLog(root, "gate-12-20261223-080000.log", "step 1 ok\nsupersecret99value leaked\nstep 3 ok");
    writeGateLog(root, "gate-13-20261223-080001.log", "supersecret99value again");
    const start = process.cwd();
    process.chdir(root);
    try {
      // sandcastleEnv() 按进程当前目录读 .sandcastle/.env，进目录再组装。没有租约按离线，注入 now 把时刻钉在
      // 记录的当天：#1138 起离线 + 超 24 小时的记录会被判遗留，这里照旧只看在跑面板本身。
      // / sandcastleEnv() reads .sandcastle/.env from the process cwd, so assemble from inside it. No lease means
      // offline; injecting now pins the moment to the records' own day — since #1138 an offline record past 24
      // hours judges leftover, while this case keeps looking at the running panel itself.
      const redact = consoleRedactor(root);
      const snap = consoleSnapshot(root, { now: () => new Date("2026-12-23T08:00:00.000Z") }, redact);
      expect(snap.running.map((r) => [r.issue, r.phase])).toEqual([
        ["12", "gate"],
        ["13", "implement"],
      ]);
      expect(snap.running[0]?.gateTail).toEqual(["step 1 ok", "*** leaked", "step 3 ok"]);
      expect(snap.running[1]?.gateTail).toEqual(["*** again"]);
    } finally {
      process.chdir(start);
    }
  });

  it("没有在跑的交付：running 为空数组", () => {
    const root = tempDir();
    saveDeliveryState(root, seeded(root, { issue: "14", delivery: "14-20261223080002", phase: "ended" }));
    expect(consoleSnapshot(root).running).toEqual([]);
  });

  it("快照的占用照控制器写的 slotState 算：working / gate-queued 都占槽位，ci-waiting 不占、单独进 ciWaiting（#1155 评审决定）", () => {
    const root = tempDir();
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223080000", phase: "gate", slotState: "working" }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080001", phase: "gate", slotState: "gate-queued" }));
    saveDeliveryState(root, seeded(root, { issue: "14", delivery: "14-20261223080002", phase: "gate", slotState: "gate-queued" }));
    saveDeliveryState(root, seeded(root, { issue: "15", delivery: "15-20261223080003", phase: "pr", slotState: "ci-waiting", pr: { id: "15", state: "open" } }));
    const snap = consoleSnapshot(root, { now: () => new Date("2026-12-23T08:05:00.000Z") });
    expect(snap.running).toHaveLength(4);
    expect(snap.infra.busy).toBe(3);
    expect(snap.infra.ciWaiting).toEqual(["15-20261223080003"]);
    expect(snap.infra.over).toBe(false);
  });

  it("gateTail 在序列化前逐行脱敏：秘密值带引号、反斜杠时 JSON 整串脱敏漏掉的，快照里也被遮住", () => {
    resetSecretsForTest();
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    // 秘密值带 `"` 和 `\`：JSON 序列化会转义成 \" 和 \\，整串脱敏匹配不上。 / A secret with `"` and `\`: JSON escapes them to \" and \\, so whole-string redaction never matches.
    writeFileSync(join(root, ".sandcastle", ".env"), 'MY_TOKEN=qu"ote\\back-99x\n');
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223080000", phase: "gate" }));
    writeGateLog(root, "gate-12-20261223-080000.log", 'token qu"ote\\back-99x in the log');
    const start = process.cwd();
    process.chdir(root);
    try {
      const redact = consoleRedactor(root);
      const raw = JSON.stringify(consoleSnapshot(root, {}, redact));
      const out = redact(raw);
      expect(out).not.toContain("back-99x");
    } finally {
      process.chdir(start);
    }
  });
});

describe("consolePage", () => {
  it("页面 HTML 含运行状态面板（表格、空状态）的骨架 id", () => {
    const html = consolePage();
    expect(html).toContain('id="running"');
    expect(html).toContain('id="running-body"');
    expect(html).toContain('id="running-empty"');
  });
});
