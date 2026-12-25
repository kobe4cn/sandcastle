// 验收产物持久化（S08c，#260）：清单的生成 / 落盘 / 读回 / 校验往返，目录布局，按日志规则（14 天）清理。
// Artifact persistence (S08c, #260): manifest build / persist / read-back / verify round-trips, the directory layout, and log-rule (14-day) pruning.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setTermLanguage } from "../src/term.ts";
import { loadOrCreateKey, signBytes } from "../src/signing.ts";
import { buildManifest, checkReasonText, localArtifactStore, manifestSignature, resumeMergeVerdict, sha256File, verifyArtifactRefs, verifyManifest } from "../src/artifacts.ts";
import type { DeliveryState } from "../src/delivery-state.ts";
import { LOG_MAX_AGE_DAYS } from "../src/log-rotate.ts";

const DAY = 24 * 60 * 60 * 1000;
// 文件的旧 mtime 和注入的 now：now 比 OLD 晚（上限 + 1）天，OLD 上的目录都算过期。
// The directories' old mtime and the injected now: now is (the cap + 1) days after OLD, so a directory stamped OLD counts as expired.
const OLD = new Date(2026, 0, 1).getTime();
const NOW = OLD + (LOG_MAX_AGE_DAYS + 1) * DAY;

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "artifacts-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});
/** 建一个文件（相对路径可带子目录）。 / Create a file (the relative path may contain subdirectories). */
const file = (dir: string, rel: string, content = "x") => {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
};
/** 造一份带截图和 RESULT.md 的产物目录，返回它。 / Make an artifact directory with shots and RESULT.md, and return it. */
const stocked = (dir: string) => {
  file(dir, "RESULT.md", "ok");
  file(dir, "shots/01-login.png", "png1");
  file(dir, "shots/02-ops.png", "png2");
  return dir;
};
const META = {
  issue: "260",
  delivery: "260-20261129040506",
  attempt: 2,
  headSha: "head-aaa",
  reviewedSha: "reviewed-bbb",
  browserAt: "browser-ccc",
  createdAt: "2026-11-29T00:00:00.000Z",
};
/** 造一份最小交付状态（只填必填字段），artifacts 可选。 / Make a minimal delivery state (required fields only), artifacts optional. */
const deliveryState = (issue: string, artifacts?: { manifestPath: string; sha: string }[]): DeliveryState => ({
  repo: "/tmp/repo",
  issue,
  delivery: `${issue}-20261129040506`,
  attempt: 1,
  phase: "gate",
  phaseResult: "ok",
  attempts: 1,
  baseSha: "base-000",
  headSha: "head-111",
  ...(artifacts ? { artifacts } : {}),
});

describe("artifacts", () => {
  it("目录布局是 .sandcastle/artifacts/<议题>/<交付>/<尝试>；清单落盘读回、校验 ok，headSha / reviewedSha / browserAt 都记进清单", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = store.dir("260", "260-20261129040506", 2);
    expect(dir).toBe(join(root, ".sandcastle", "artifacts", "260", "260-20261129040506", "2"));
    stocked(dir);
    const manifestPath = store.writeManifest(dir, buildManifest(dir, META));
    expect(manifestPath).toBe(join(dir, "manifest.json"));
    const back = store.readManifest(dir);
    expect(back).toMatchObject({ headSha: "head-aaa", reviewedSha: "reviewed-bbb", browserAt: "browser-ccc", attempt: 2 });
    // 清单不含 manifest.json 自身，路径相对清单目录、递归带子目录。 / The manifest excludes manifest.json itself; paths are relative to its directory, recursing into subdirectories.
    expect(back?.files.map((f) => f.path).sort()).toEqual(["RESULT.md", "shots/01-login.png", "shots/02-ops.png"]);
    expect(back?.files.find((f) => f.path === "shots/01-login.png")).toMatchObject({ sha256: expect.any(String), bytes: 4 });
    expect(verifyManifest(dir, back)).toEqual({ ok: true });
  });

  it("改一个字节、删一个文件、清单 JSON 损坏、清单缺失都校验失败", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("260", "260-20261129040506", 1));
    store.writeManifest(dir, buildManifest(dir, { ...META, attempt: 1 }));

    const changed = join(dir, "shots/01-login.png");
    writeFileSync(changed, "pngX");
    const back = store.readManifest(dir);
    expect(verifyManifest(dir, back)).toMatchObject({ ok: false });

    writeFileSync(changed, "png1");
    rmSync(join(dir, "RESULT.md"));
    expect(verifyManifest(dir, store.readManifest(dir))).toMatchObject({ ok: false });

    file(dir, "RESULT.md", "ok");
    writeFileSync(join(dir, "manifest.json"), "{oops");
    expect(store.readManifest(dir)).toBeNull();
    expect(verifyManifest(dir, null)).toMatchObject({ ok: false });

    rmSync(join(dir, "manifest.json"));
    expect(verifyManifest(dir, store.readManifest(dir))).toMatchObject({ ok: false });
  });

  // 恢复时产物引用校验（S09c-2，#290）：refs 是交付状态里记的 {manifestPath, sha}，四条覆盖通过、清单缺失、
  // 清单自身 sha 不符、产物文件被改。/ The resume-side artifact-ref check (S09c-2, #290): refs are the delivery
  // state's {manifestPath, sha} entries; four cases cover pass, missing manifest, manifest-sha mismatch, and a modified artifact file.
  it("verifyArtifactRefs：清单和产物都完好时通过", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("290", "290-20261129040506", 1));
    const manifestPath = store.writeManifest(dir, buildManifest(dir, { ...META, issue: "290", attempt: 1 }));
    expect(verifyArtifactRefs([{ manifestPath, sha: sha256File(manifestPath) }], store)).toEqual({ ok: true });
  });

  it("verifyArtifactRefs：清单缺失（目录不在）失败", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const missing = join(store.dir("290", "290-20261129040506", 1), "manifest.json");
    expect(verifyArtifactRefs([{ manifestPath: missing, sha: "whatever" }], store)).toMatchObject({ ok: false });
  });

  it("verifyArtifactRefs：清单自身 sha 不符（清单落盘后被动过）失败", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("290", "290-20261129040506", 1));
    const manifestPath = store.writeManifest(dir, buildManifest(dir, { ...META, issue: "290", attempt: 1 }));
    // 重写 manifest.json（内容变了但仍是合法清单）：产物文件没动，靠清单自身 sha 抓出来。 / Rewrite manifest.json (different content, still a valid manifest): the artifact files are untouched, so only the manifest's own sha catches it.
    writeFileSync(manifestPath, `${JSON.stringify(store.readManifest(dir), null, 2)}\n`);
    expect(verifyArtifactRefs([{ manifestPath, sha: sha256File(join(dir, "shots/01-login.png")) }], store)).toMatchObject({ ok: false });
  });

  it("verifyArtifactRefs：产物文件被改（清单自身 sha 吻合）失败", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("290", "290-20261129040506", 1));
    const manifestPath = store.writeManifest(dir, buildManifest(dir, { ...META, issue: "290", attempt: 1 }));
    writeFileSync(join(dir, "shots/01-login.png"), "pngX");
    expect(verifyArtifactRefs([{ manifestPath, sha: sha256File(manifestPath) }], store)).toMatchObject({ ok: false });
  });

  // 恢复合并的整体判定（S09c-3，#291）：本地交付状态整份丢失（null）不过关，没记产物通过，记了产物按
  // verifyArtifactRefs 判。/ The overall resume-merge verdict (S09c-3, #291): a wholly missing local delivery state
  // (null) fails, no recorded artifacts passes, and recorded artifacts follow verifyArtifactRefs.
  it("resumeMergeVerdict：本地交付状态整份丢失（null）不过关，reason 为 local delivery state missing", () => {
    expect(resumeMergeVerdict(null)).toEqual({ ok: false, reason: "local delivery state missing" });
  });

  it("resumeMergeVerdict：状态存在但没记 artifacts 时通过", () => {
    expect(resumeMergeVerdict(deliveryState("291"))).toEqual({ ok: true });
  });

  it("resumeMergeVerdict：状态记了 artifacts 且完好时通过", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("291", "291-20261129040506", 1));
    const manifestPath = store.writeManifest(dir, buildManifest(dir, { ...META, issue: "291", attempt: 1 }));
    expect(resumeMergeVerdict(deliveryState("291", [{ manifestPath, sha: sha256File(manifestPath) }]), store)).toEqual({ ok: true });
  });

  it("resumeMergeVerdict：清单缺失时不过关，结论与 verifyArtifactRefs 一致", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const missing = join(store.dir("291", "291-20261129040506", 1), "manifest.json");
    const refs = [{ manifestPath: missing, sha: "whatever" }];
    expect(resumeMergeVerdict(deliveryState("291", refs), store)).toEqual(verifyArtifactRefs(refs, store));
  });

  it("prune 删掉超过 14 天的 <议题>/<交付> 目录（14 天整保留），删完空的议题目录也删", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const base = join(root, ".sandcastle", "artifacts");
    const old1 = stocked(join(base, "12", "260-20260101-000000"));
    const edge = stocked(join(base, "12", "260-20260115-000000"));
    const fresh = stocked(join(base, "12", "260-20260116-000000"));
    const old2 = stocked(join(base, "13", "260-20260101-000000"));
    for (const [d, at] of [[old1, OLD], [edge, NOW - LOG_MAX_AGE_DAYS * DAY], [fresh, NOW], [old2, OLD]] as const) {
      utimesSync(d, new Date(at), new Date(at));
    }
    const removed = store.prune(NOW);
    expect(removed).toEqual(["12/260-20260101-000000", "13/260-20260101-000000", "13"]);
    expect(existsSync(old1)).toBe(false);
    expect(existsSync(old2)).toBe(false);
    // 14 天内（含正好 14 天）的保留，议题目录 12 还有剩、不删；13 删空了连议题目录一起删。
    // Within 14 days (exactly 14 included) stays; issue 12 still has deliveries so it stays, while emptied issue 13 goes with them.
    expect(existsSync(edge)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(join(base, "12"))).toBe(true);
    expect(existsSync(join(base, "13"))).toBe(false);
    expect(store.prune(NOW)).toEqual([]);
  });

  it("校验失败原因按界面语言显示，路径原样 / failure reasons follow the UI language, paths kept", () => {
    try {
      setTermLanguage("zh", {});
      expect(checkReasonText("sha256 mismatch: a.png")).toBe("sha256 不符（文件被改过）：a.png");
      expect(checkReasonText("file missing: RESULT.md")).toBe("文件缺失：RESULT.md");
      expect(checkReasonText("manifest sha256 mismatch: /x/manifest.json")).toBe("清单本身的 sha256 不符：/x/manifest.json");
      expect(checkReasonText("manifest missing or unreadable")).toBe("清单缺失或读不出");
      expect(checkReasonText("signature mismatch (manifest replaced)")).toBe("签名不符（清单被换）");
      setTermLanguage("en", {});
      expect(checkReasonText("file missing: RESULT.md")).toBe("file missing: RESULT.md");
      expect(checkReasonText("signature mismatch (manifest replaced)")).toBe("signature mismatch (manifest replaced)");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  // 清单签名（#410，#375 决定 1A）：manifestSignature 按交付记录里记的 sig / publicKey 验落盘清单的原始字节，
  // 区分 ok / unsigned（旧记录没签）/ mismatch（清单被换）。/ Manifest signing (#410, #375's decision 1A):
  // manifestSignature checks the on-disk manifest's raw bytes against the sig / publicKey recorded in the delivery
  // state, telling ok / unsigned (an old unsigned record) / mismatch (the manifest was replaced) apart.
  it("manifestSignature：没签的旧记录 unsigned；签过且清单没动 ok；只带 sig 或 publicKey 之一 mismatch；清单被改（签名不变）或读不出 mismatch（验收标准 3）", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("410", "410-20261129040506", 1));
    const manifestPath = store.writeManifest(dir, buildManifest(dir, { ...META, issue: "410", attempt: 1 }));
    const { privateKey, publicKeyPem } = loadOrCreateKey(join(tmp(), "signing"));
    const sig = signBytes(readFileSync(manifestPath), privateKey);
    expect(manifestSignature(manifestPath, {})).toBe("unsigned");
    expect(manifestSignature(manifestPath, { sig })).toBe("mismatch");
    expect(manifestSignature(manifestPath, { publicKey: publicKeyPem })).toBe("mismatch");
    expect(manifestSignature(manifestPath, { sig, publicKey: publicKeyPem })).toBe("ok");
    // 改清单 JSON（内容仍是合法清单）、签名不变：签的原始字节对不上。 / Rewrite the manifest JSON (still a valid manifest) with the signature unchanged: the signed raw bytes no longer match.
    writeFileSync(manifestPath, `${JSON.stringify(store.readManifest(dir), null, 2)}\n`);
    expect(manifestSignature(manifestPath, { sig, publicKey: publicKeyPem })).toBe("mismatch");
    // 清单读不出也判 mismatch：验签的输入没了，按不通过处理（fail-closed）。 / An unreadable manifest is a mismatch too: the input to verification is gone, which fails closed.
    expect(manifestSignature(join(dir, "gone.json"), { sig, publicKey: publicKeyPem })).toBe("mismatch");
  });
});
