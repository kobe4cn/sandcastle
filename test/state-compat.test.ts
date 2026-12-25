// 1.0 兼容承诺的守护测试（#376，ADR 0013「状态与配置兼容」）：test/state-snapshots/v0.3/ 是按类型手写的
// 0.3 版状态快照（不拷真实项目的 .sandcastle/logs，避免带进项目内部信息），每份额外带一个未知字段，
// 模拟「更新版本写的」。新版本必须原样读回：readDeliveryState / listDeliveryHistory / readManifest /
// readEvents / readLease 不返回 null、关键字段值正确，summarize 和 buildDeliveryIndex 能建出结果——
// 这是 CI 里「旧版本状态文件能被新版本读」的那道测试；改状态文件格式时先在这里加新版本的快照目录，
// 再动读取代码。
// The guard test for the 1.0 compatibility promise (#376, ADR 0013 "state and config compatibility"):
// test/state-snapshots/v0.3/ holds hand-written 0.3 state snapshots per type (never copied from a real project's
// .sandcastle/logs, so no project internals leak), each carrying an extra unknown field to emulate "written by a
// newer version". A new version must read them back as they are: readDeliveryState / listDeliveryHistory /
// readManifest / readEvents / readLease never return null, key fields keep their values, and summarize and
// buildDeliveryIndex build results — this is the CI test that "state files written by an old version are read by
// the new one"; when changing a state file's format, add the new version's snapshot directory here first, then
// touch the readers.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { localArtifactStore } from "../src/artifacts.ts";
import { buildDeliveryIndex } from "../src/delivery-index.ts";
import { listDeliveryHistory, readDeliveryState } from "../src/delivery-state.ts";
import { readDigestState } from "../src/digest.ts";
import { readLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { readEvents, summarize } from "../src/ops.ts";
import { readPrAcceptState } from "../src/pr-accept.ts";

const SNAPSHOT = fileURLToPath(new URL("./state-snapshots/v0.3", import.meta.url));
const V13_SNAPSHOT = fileURLToPath(new URL("./state-snapshots/v1.3", import.meta.url));

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 把快照整棵拷成临时 root 下的 .sandcastle/（临时目录用法照 test/ops.test.ts 开头），默认 v0.3，别的版本传目录名。 / Copy a snapshot in whole as a temp root's .sandcastle/ (temp-dir setup as at the top of test/ops.test.ts); v0.3 by default, other versions by directory name. */
const seeded = (version = "v0.3"): string => {
  const root = mkdtempSync(join(tmpdir(), "sandpipe-compat-"));
  dirs.push(root);
  cpSync(fileURLToPath(new URL(`./state-snapshots/${version}`, import.meta.url)), join(root, ".sandcastle"), { recursive: true });
  return root;
};

/** 注入的租约探测：host 是 here、pid 活着、procStart 对得上（照 test/ops.test.ts 的 deps）。 / Injected lease probes: host "here", a live pid, a matching procStart (deps as in test/ops.test.ts). */
const deps = { hostname: "here", lease: { alive: () => true, procStart: () => "111" } };

describe("v0.3 状态快照：新版本能读旧版本写的状态 / v0.3 state snapshots: a new version reads old state", () => {
  it("readDeliveryState：两个议题的当前状态都读得回，未知字段不挡（验收标准 1）", () => {
    const root = seeded();
    const a = readDeliveryState(root, "101");
    expect(a?.issue).toBe("101");
    expect(a?.delivery).toBe("101-20261001093000");
    expect(a?.attempt).toBe(2);
    expect(a?.phase).toBe("gate");
    expect(a?.phaseResult).toBe("running");
    expect(a?.reviewedSha).toBe("2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5");
    expect(a?.artifacts?.[0]?.manifestPath).toBe(".sandcastle/artifacts/101/101-20261001093000/2/manifest.json");
    expect(a?.services).toEqual(["sp_1a2b3c_101_20261001093000_9f1e"]);
    const b = readDeliveryState(root, "102");
    expect(b?.phase).toBe("ended");
    expect(b?.phaseResult).toBe("ok");
    expect(b?.pr).toEqual({ id: "911", state: "merged" });
  });

  it("listDeliveryHistory：101 的两次尝试按序读得回，带未知字段的历史不跳过（验收标准 1）", () => {
    const root = seeded();
    const history = listDeliveryHistory(root, "101");
    expect(history.map((s) => s.attempt)).toEqual([1, 2]);
    expect(history[0]?.phaseResult).toBe("failed");
    expect(history[1]?.phaseResult).toBe("running");
    expect(listDeliveryHistory(root, "102")).toEqual([]);
  });

  it("readManifest：产物清单读得回、文件校验通过（验收标准 1）", () => {
    const root = seeded();
    const store = localArtifactStore(root);
    const dir = store.dir("101", "101-20261001093000", 2);
    const m = store.readManifest(dir);
    expect(m?.files.map((f) => f.path)).toEqual(["RESULT.md", "evidence.md"]);
    const attempt = buildDeliveryIndex(root, "101").issues[0]?.deliveries[0]?.attempts.find((x) => x.attempt === 2);
    expect(attempt?.check.ok).toBe(true);
  });

  it("readEvents：三条事件都读得回，带未知字段的那条不丢（验收标准 1）", () => {
    const root = seeded();
    const events = readEvents(root);
    expect(events.map((e) => e.class)).toEqual(["code", "transient", "policy"]);
    expect(events[0]).toMatchObject({ issue: "101", delivery: "101-20261001093000", attempt: 1, phase: "gate" });
    expect(events[2]).toMatchObject({ issue: "101", attempt: 2 });
  });

  it("readLease 和 summarize：JSON 租约读得回；别的机器的锁一律有效，不因未知字段变垃圾（验收标准 1）", () => {
    const root = seeded();
    const lease = readLease(readFileSync(runLockPath(root), "utf8"), "here");
    expect(lease).toEqual({ pid: 4242, host: "old-machine", procStart: "777", startedAt: "2026-10-01T08:50:00.000Z", heartbeatAt: "2026-10-01T09:31:00.000Z" });
    const s = summarize(root, deps);
    expect(s.lease.valid).toBe(true);
    expect(s.current.map((x) => x.issue)).toEqual(["101", "102"]);
    expect(s.history.map((x) => x.state.attempt)).toEqual([1, 2]);
    expect(s.history[0]?.lastFailureClass).toBe("code");
    expect(s.events).toHaveLength(3);
  });

  it("旧格式 run.lock（文件里只有一个 pid）：按同 host、procStart 未知读，照样有效（验收标准 1）", () => {
    const root = seeded();
    writeFileSync(runLockPath(root), readFileSync(join(SNAPSHOT, "logs/run.lock.pre-json"), "utf8"));
    const s = summarize(root, deps);
    expect(s.lease.lease).toEqual({ pid: 4242, host: "here", startedAt: "", heartbeatAt: "" });
    expect(s.lease.valid).toBe(true);
  });

  it("buildDeliveryIndex：整仓和单个议题都能建出结果，产物树里的尝试都数到（验收标准 1）", () => {
    const root = seeded();
    const idx = buildDeliveryIndex(root);
    expect(idx.issues.map((i) => i.issue)).toEqual(["101", "102"]);
    const a = idx.issues[0];
    expect(a?.state?.delivery).toBe("101-20261001093000");
    expect(a?.deliveries[0]?.attempts.map((x) => x.attempt)).toEqual([1, 2]);
    // 尝试 1 没有产物目录：清单缺失按 not ok；尝试 2 校验通过。
    // Attempt 1 has no artifact directory: the missing manifest counts as not ok; attempt 2 verifies.
    const checks = a?.deliveries[0]?.attempts.map((x) => x.check.ok);
    expect(checks).toEqual([false, true]);
    // 102 那条没带尝试号的事件挂在议题级，不进 orphanEvents。
    // 102's event without an attempt number sits at ticket level, not in orphanEvents.
    expect(idx.issues[1]?.events).toHaveLength(1);
    expect(idx.orphanEvents).toEqual([]);
    const only = buildDeliveryIndex(root, "102");
    expect(only.issues.map((i) => i.issue)).toEqual(["102"]);
    expect(only.issues[0]?.state?.pr?.state).toBe("merged");
  });
});

describe("v1.3 状态快照：digest.json 读得回 / v1.3 state snapshot: digest.json reads back", () => {
  it("readDigestState：lastSent 读得回，未知字段不挡（ADR 0013）", () => {
    const root = seeded("v1.3");
    expect(readDigestState(root)).toEqual({ lastSent: "2026-12-01" });
  });
});

describe("v1.3 状态快照：pr-accept.json 读得回 / v1.3 state snapshot: pr-accept.json reads back", () => {
  it("readPrAcceptState：已验 SHA 读得回，未知字段不挡、单条坏的丢掉（ADR 0013，验收标准 2）", () => {
    const root = seeded("v1.3");
    expect(readPrAcceptState(root)).toEqual({ prs: { "801": { shas: ["aaa111", "bbb222"] } } });
  });

  it("readPrAcceptState：带 results 的版本读得回，坏条目只丢自己、未知字段忽略（ADR 0013，验收标准 3）", () => {
    // 当前版本目录已是 v1.3，带 results 的快照用新文件名另存，用例里摆到 pr-accept.json 的位置再读（照旧格式 run.lock 的做法）。
    // The current version directory is already v1.3, so the results-carrying snapshot sits under a new file name; the case moves it into pr-accept.json's place before reading (as the old-format run.lock case does).
    const root = seeded("v1.3");
    writeFileSync(join(root, ".sandcastle", "logs", "pr-accept.json"), readFileSync(join(V13_SNAPSHOT, "logs", "pr-accept-results.json"), "utf8"));
    expect(readPrAcceptState(root)).toEqual({
      prs: {
        "801": {
          shas: ["aaa111"],
          results: [
            { sha: "aaa111", verdict: "merge", at: "2026-12-01T09:00:00.000Z" },
            { sha: "bbb222", verdict: "conflict", at: "2026-12-02T09:30:00.000Z", report: "2 个文件冲突" },
          ],
        },
        // verdict 不在四个值里、缺 at、report 非字符串：各丢各的，剩 0 条就没有 results 键。
        // A verdict outside the four values, a missing at, a non-string report: each drops itself; none left means no results key.
        "802": { shas: ["x"] },
        "803": { shas: ["s3"] },
        "804": { shas: ["s4"], results: [{ sha: "s4", verdict: "human", at: "2026-12-04T09:00:00.000Z" }] },
      },
    });
  });
});
