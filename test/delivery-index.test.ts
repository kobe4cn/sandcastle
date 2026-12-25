// 产物索引（S11a，#286）：buildDeliveryIndex 把交付状态、产物清单（附校验结论）、失败事件、会话 / 门槛日志
// 按「议题 → 交付 → 尝试」归并成一份只读索引；只读容错（坏行跳过、非数字目录忽略、越出 root 的 manifestPath 不跟）。
// 传镜像时先补下载 S3 上有、本地缺的尝试，下载失败清掉新建的目录（#343）。
// Delivery index (S11a, #286): buildDeliveryIndex merges the delivery states, artifact manifests (with their
// verification verdicts), failure events and session / gate logs into one read-only index by "issue → delivery →
// attempt"; read-only and tolerant (broken lines skipped, non-numeric directories ignored, a manifestPath escaping
// root never followed). With a mirror, attempts S3 holds and the tree lacks are pulled back first, and a failed
// download cleans the directory it created (#343).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildManifest, localArtifactStore } from "../src/artifacts.ts";
import type { DeliveryState } from "../src/delivery-state.ts";
import { buildDeliveryIndex } from "../src/delivery-index.ts";

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "delivery-index-"));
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

/** 造一个带产物和清单的尝试目录，返回清单路径。churn 为 true 时改一个字节让校验失败。 / Stock an attempt directory with files and a manifest, returning the manifest path; churn true flips a byte so verification fails. */
const stockAttempt = (root: string, issue: string, delivery: string, attempt: number, churn = false) => {
  const store = localArtifactStore(root);
  const dir = store.dir(issue, delivery, attempt);
  file(dir, "RESULT.md", "ok");
  file(dir, "shots/01-login.png", "png1");
  const path = store.writeManifest(dir, buildManifest(dir, { issue, delivery, attempt, createdAt: "2026-11-29T00:00:00.000Z" }));
  if (churn) writeFileSync(join(dir, "shots", "01-login.png"), "pngX");
  return path;
};

/** 往 events.jsonl 追加几行（对象逐行 JSON；字符串原样写，便于塞坏行）。 / Append lines to events.jsonl (objects one JSON per line; strings written verbatim, handy for broken lines). */
const saveEvents = (root: string, lines: (object | string)[]) => {
  file(root, join(".sandcastle", "logs", "events.jsonl"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
};

/** root 下全部文件和内容（证只读用）。 / Every file under root with its content (to prove read-only). */
const snapshot = (root: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out[p] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
};

const ev = (o: Partial<{ at: string; issue: string; delivery: string; attempt: number; phase: string; class: string; reason: string }>) => ({
  at: "2026-11-29T00:00:00.000Z",
  phase: "gate",
  class: "code",
  reason: "tests failed",
  ...o,
});

describe("delivery-index", () => {
  it("两次交付各一次尝试：状态、清单（附校验结论）、事件、日志都按议题 → 交付 → 尝试归并", () => {
    const root = tmp();
    const d1 = "12-20261128040506";
    const d2 = "12-20261129040506";
    stockAttempt(root, "12", d1, 1);
    stockAttempt(root, "12", d2, 1, true);
    saveState(root, state("12", d2, 1));
    saveEvents(root, [
      ev({ issue: "12", delivery: d1, attempt: 1, class: "code" }),
      ev({ issue: "12", delivery: d2, attempt: 1, class: "transient", reason: "network down" }),
      ev({ issue: "12", phase: "start", class: "policy", reason: "runPolicy 为 enforce" }),
      ev({ phase: "start", class: "policy", reason: "runPolicy 为 enforce" }),
    ]);
    file(root, join(".sandcastle", "logs", "sandcastle-issue-12-implement-12-1.log"));
    file(root, join(".sandcastle", "logs", "gate-12-20261129040506.log"));
    file(root, join(".sandcastle", "logs", "errors.log"), "boom\n");

    const idx = buildDeliveryIndex(root, "12");
    expect(idx.orphanEvents).toHaveLength(0);
    expect(idx.issues).toHaveLength(1);
    const issue = idx.issues[0];
    expect(issue.issue).toBe("12");
    expect(issue.state?.delivery).toBe(d2);
    expect(issue.deliveries.map((d) => d.delivery)).toEqual([d1, d2]);
    // 旧交付只能从产物目录和事件找回来：状态只记最近一次。 / An old delivery comes back only from the artifact tree and events: the state records just the latest.
    const first = issue.deliveries[0];
    expect(first.attempts).toHaveLength(1);
    expect(first.attempts[0].dir).toBe(`.sandcastle/artifacts/12/${d1}/1`);
    expect(first.attempts[0].manifest?.files.map((f) => f.path)).toEqual(["RESULT.md", "shots/01-login.png"]);
    expect(first.attempts[0].check).toEqual({ ok: true });
    expect(first.attempts[0].events.map((e) => e.class)).toEqual(["code"]);
    expect(typeof first.ageMs).toBe("number");
    expect(first.ageMs).toBeGreaterThanOrEqual(0);
    // 改了一个字节的尝试校验失败。 / The attempt with a flipped byte fails verification.
    const second = issue.deliveries[1];
    expect(second.attempts[0].check).toEqual({ ok: false, reason: "sha256 mismatch: shots/01-login.png" });
    expect(second.attempts[0].events.map((e) => e.reason)).toEqual(["network down"]);
    // 缺 delivery 的事件挂议题级；会话日志（真名带分支前缀）和门槛日志都在，errors.log 不属于任何议题不算。
    expect(issue.events.map((e) => e.class)).toEqual(["policy"]);
    expect(issue.logs).toEqual([".sandcastle/logs/gate-12-20261129040506.log", ".sandcastle/logs/sandcastle-issue-12-implement-12-1.log"]);
  });

  it("events.jsonl 的坏行跳过，不影响其余事件", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveEvents(root, ["{oops", ev({ issue: "12", delivery: d, attempt: 1 }), "", "not json", ev({ issue: "12", class: "policy" })]);
    const idx = buildDeliveryIndex(root);
    const issue = idx.issues[0];
    expect(issue.deliveries[0].attempts[0].events).toHaveLength(1);
    expect(issue.events).toHaveLength(1);
  });

  it("非数字的议题目录、尝试目录和议题号文件被忽略", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    stockAttempt(root, "abc", "abc-20261129040506", 1);
    file(root, join(".sandcastle", "artifacts", "12", d, "x", "manifest.json"), "{}");
    saveState(root, state("abc", "abc-20261129040506", 1));
    const idx = buildDeliveryIndex(root);
    expect(idx.issues.map((i) => i.issue)).toEqual(["12"]);
    expect(idx.issues[0].deliveries[0].attempts.map((a) => a.attempt)).toEqual([1]);
  });

  it("状态里的 manifestPath 越出 root 时被忽略；落在 root 里、目录已不在的仍列出该尝试（清单缺失）", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    dirs.push(outside);
    saveState(root, state("12", d, 1, { artifacts: [
      { manifestPath: join(outside, ".sandcastle", "artifacts", "12", d, "2", "manifest.json"), sha: "aa" },
      { manifestPath: join(root, ".sandcastle", "artifacts", "12", d, "3", "manifest.json"), sha: "bb" },
    ] }));
    const idx = buildDeliveryIndex(root, "12");
    const attempts = idx.issues[0].deliveries[0].attempts;
    expect(attempts.map((a) => a.attempt)).toEqual([1, 3]);
    expect(attempts[1].manifest).toBeNull();
    expect(attempts[1].check).toEqual({ ok: false, reason: "manifest missing or unreadable" });
  });

  it("事件和状态里的交付 ID 带 .. 时不跟去 root 外：不建尝试，事件留在议题级", () => {
    const root = tmp();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    dirs.push(outside);
    const evil = `../../../../${basename(outside)}/evil`;
    const store = localArtifactStore(root);
    const dir = store.dir("12", evil, 1);
    expect(dir.startsWith(outside)).toBe(true);
    file(dir, "RESULT.md", "secret");
    store.writeManifest(dir, buildManifest(dir, { issue: "12", delivery: evil, attempt: 1, createdAt: "2026-11-29T00:00:00.000Z" }));
    saveEvents(root, [ev({ issue: "12", delivery: evil, attempt: 1 })]);
    saveState(root, state("12", "..", 1));
    const idx = buildDeliveryIndex(root, "12");
    expect(idx.issues).toHaveLength(1);
    expect(idx.issues[0].state?.delivery).toBe("..");
    expect(idx.issues[0].deliveries.map((d) => d.delivery)).not.toContain(evil);
    expect(idx.issues[0].deliveries.map((d) => d.delivery)).not.toContain("..");
    expect(idx.issues[0].deliveries.flatMap((d) => d.attempts).some((a) => a.manifest !== null)).toBe(false);
    expect(idx.issues[0].events).toHaveLength(1);
    expect(idx.issues[0].events[0].delivery).toBe(evil);
  });

  it("不传议题号时列出全部议题（按议题号数值序），事件里没目录的交付也从事件找回来", () => {
    const root = tmp();
    const d9 = "9-20261128040506";
    const d10 = "10-20261129040506";
    stockAttempt(root, "9", d9, 1);
    saveState(root, state("10", d10, 2));
    saveEvents(root, [ev({ issue: "10", delivery: d10, attempt: 2, class: "resource", reason: "memory limit" })]);
    const idx = buildDeliveryIndex(root);
    expect(idx.issues.map((i) => i.issue)).toEqual(["9", "10"]);
    expect(idx.issues[1].state?.delivery).toBe(d10);
    // 议题 10 没有产物目录：尝试只有事件这一条线索，目录按布局推出、清单按缺失算。 / Issue 10 has no artifact directory: the attempt exists only through the event, the directory follows the layout and the manifest counts as missing.
    const only = idx.issues[1].deliveries[0].attempts[0];
    expect(only.attempt).toBe(2);
    expect(only.dir).toBe(`.sandcastle/artifacts/10/${d10}/2`);
    expect(only.check).toEqual({ ok: false, reason: "manifest missing or unreadable" });
    expect(only.events.map((e) => e.class)).toEqual(["resource"]);
  });

  it("只读：建索引前后目录和文件内容一模一样", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    saveEvents(root, [ev({ issue: "12", delivery: d, attempt: 1 })]);
    file(root, join(".sandcastle", "logs", "gate-12-20261129040506.log"), "…\n");
    const before = snapshot(root);
    buildDeliveryIndex(root);
    expect(snapshot(root)).toEqual(before);
  });

  it("空 root：没有议题、没有事件，不抛", () => {
    const root = tmp();
    expect(buildDeliveryIndex(root)).toEqual({ issues: [], orphanEvents: [] });
  });

  it("传镜像：S3 上有、本地缺的尝试先补下载，照常进索引并通过校验；已在本地的不调 ensureLocal", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    // 「S3」：尝试 2 只存在于远端副本里。 / "S3": attempt 2 lives only in the remote copy.
    const remote = tmp();
    const remoteDir = dirname(stockAttempt(remote, "12", d, 2));
    const pulled: string[] = [];
    const mirror = {
      list: (issue?: string) => (issue === undefined || issue === "12" ? [{ issue: "12", delivery: d, attempt: 2 }, { issue: "12", delivery: d, attempt: 1 }] : []),
      ensureLocal: (dir: string) => {
        pulled.push(dir);
        cpSync(remoteDir, dir, { recursive: true });
      },
    };
    const idx = buildDeliveryIndex(root, "12", mirror);
    // 尝试 1 已在本地，不调 ensureLocal（省一次 aws）。 / Attempt 1 is local already, ensureLocal is never called for it (saves an aws run).
    expect(pulled).toEqual([join(root, ".sandcastle", "artifacts", "12", d, "2")]);
    const attempts = idx.issues[0].deliveries[0].attempts;
    expect(attempts.map((a) => a.attempt)).toEqual([1, 2]);
    expect(attempts[1].dir).toBe(`.sandcastle/artifacts/12/${d}/2`);
    expect(attempts[1].check).toEqual({ ok: true });
    expect(attempts[1].manifest?.files.map((f) => f.path)).toEqual(["RESULT.md", "shots/01-login.png"]);
  });

  it("传镜像：下载回来的尝试照常校验清单，篡改过的报失败", () => {
    const root = tmp();
    const d = "12-20261129040506";
    const remote = tmp();
    const remoteDir = dirname(stockAttempt(remote, "12", d, 2, true));
    const mirror = {
      list: () => [{ issue: "12", delivery: d, attempt: 2 }],
      ensureLocal: (dir: string) => cpSync(remoteDir, dir, { recursive: true }),
    };
    const idx = buildDeliveryIndex(root, "12", mirror);
    expect(idx.issues[0].deliveries[0].attempts.map((a) => a.attempt)).toEqual([2]);
    expect(idx.issues[0].deliveries[0].attempts[0].check).toEqual({ ok: false, reason: "sha256 mismatch: shots/01-login.png" });
  });

  it("传镜像：下载失败（清单仍不在）清掉新建的目录，该尝试不进索引；不安全的交付 ID 不拼路径", () => {
    const root = tmp();
    const d = "12-20261129040506";
    stockAttempt(root, "12", d, 1);
    saveState(root, state("12", d, 1));
    saveEvents(root, [ev({ issue: "12", delivery: d, attempt: 1 })]);
    file(root, join(".sandcastle", "logs", "gate-12-20261129040506.log"), "…\n");
    const before = snapshot(root);
    const pulled: string[] = [];
    const mirror = {
      list: () => [
        { issue: "12", delivery: d, attempt: 2 },
        { issue: "12", delivery: "12-20261129040507", attempt: 3 },
        { issue: "12", delivery: "../evil", attempt: 1 },
      ],
      ensureLocal: (dir: string) => {
        pulled.push(dir);
        mkdirSync(dir, { recursive: true });
      },
    };
    const idx = buildDeliveryIndex(root, "12", mirror);
    expect(idx.issues[0].deliveries.map((x) => x.delivery)).toEqual([d]);
    expect(idx.issues[0].deliveries[0].attempts.map((a) => a.attempt)).toEqual([1]);
    // 前两个尝试的目录建了又清（尝试层、交付层各一种）；`../evil` 不调 ensureLocal、不拼路径。
    // The first two attempts' directories are created and cleaned again (one at the attempt level, one at the delivery level); `../evil` never reaches ensureLocal and is never joined into a path.
    expect(pulled).toEqual([
      join(root, ".sandcastle", "artifacts", "12", d, "2"),
      join(root, ".sandcastle", "artifacts", "12", "12-20261129040507", "3"),
    ]);
    expect(existsSync(join(root, ".sandcastle", "artifacts", "evil"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
  });

  it("传镜像且传了议题号：镜像给出其他议题的尝试不跟，只补下载本议题的", () => {
    const root = tmp();
    const remote = tmp();
    const remoteDir = dirname(stockAttempt(remote, "13", "13-20261129040506", 1));
    const pulled: string[] = [];
    const mirror = {
      list: () => [
        { issue: "13", delivery: "13-20261129040506", attempt: 1 },
        { issue: "12", delivery: "12-20261129040506", attempt: 2 },
      ],
      ensureLocal: (dir: string) => {
        pulled.push(dir);
        cpSync(remoteDir, dir, { recursive: true });
      },
    };
    const idx = buildDeliveryIndex(root, "12", mirror);
    expect(pulled).toEqual([join(root, ".sandcastle", "artifacts", "12", "12-20261129040506", "2")]);
    expect(idx.issues.map((i) => i.issue)).toEqual(["12"]);
    expect(idx.issues[0].deliveries[0].attempts[0].check).toEqual({ ok: true });
  });

  it("兜底交付 ID（unknown）不带 ageMs；议题号不是数字的事件进 orphanEvents", () => {
    const root = tmp();
    saveEvents(root, [ev({ issue: "abc", delivery: "unknown" }), ev({ phase: "start", class: "policy" })]);
    saveState(root, state("12", "unknown", 1));
    const idx = buildDeliveryIndex(root);
    expect(idx.issues).toHaveLength(1);
    expect(idx.issues[0].deliveries[0].ageMs).toBeUndefined();
    expect(idx.orphanEvents).toHaveLength(2);
  });
});
