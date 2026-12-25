// 验收产物持久化（S08c，#260，ADR 0009「本地目录 + 清单」）：浏览器验收产物（截图、RESULT.md）不再放系统
// 临时目录，改存项目内 `.sandcastle/artifacts/<议题>/<交付>/<尝试>/`，每个目录带一份 manifest.json——每个文件的
// 相对路径、sha256、字节数，加上清单级的 headSha / reviewedSha / browserAt（验收时的 HEAD 和评审通过时的 SHA，
// 只作证据）。清单校验值不符或清单缺失时 verifyManifest 返回失败；但清单不参与任何门槛、评审或浏览器验收的
// 判定（ADR 0005 的过期判定不动），按日志规则（LOG_MAX_AGE_DAYS）清理。存储接口可替换：第一版本地目录，
// S12a（#326）起本地目录之外可配 S3 镜像（src/artifact-mirror.ts，本地仍是工作副本、接口不变）。
// Artifact persistence (S08c, #260, ADR 0009 "local directory + manifest"): browser-check output (screenshots,
// RESULT.md) no longer lives in the system temp directory but under the project's
// `.sandcastle/artifacts/<issue>/<delivery>/<attempt>/`, each with a manifest.json — every file's relative path,
// sha256 and byte count, plus the manifest-level headSha / reviewedSha / browserAt (HEAD at the check and the SHA at
// the passed review; evidence only). verifyManifest fails on a checksum mismatch or a missing manifest, yet the
// manifest never feeds any gate, review or browser-staleness decision (ADR 0005's staleness rules stay put), and it's
// pruned by the log rules (LOG_MAX_AGE_DAYS). The store interface is swappable: a local directory first; since S12a
// (#326) an S3 mirror can sit alongside it (src/artifact-mirror.ts; the local directory stays the working copy and the
// interface is unchanged).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { writeJsonAtomic } from "./delivery-state.ts";
import { verifyBytes } from "./signing.ts";
// 两个模块已经在互相引值（这里引 delivery-state 的 writeJsonAtomic，那边引本模块的 byCodePoint），DeliveryState
// 只当类型用，按类型引（编译后擦掉）不给运行时的环再加一条边。 / The two modules already import values from each
// other (this one takes writeJsonAtomic from delivery-state, that one takes byCodePoint from here); DeliveryState is
// used as a type only, and a type import (erased after compilation) adds no edge to the runtime cycle.
import type { DeliveryState } from "./delivery-state.ts";
import { LOG_MAX_AGE_DAYS } from "./log-rotate.ts";
import { t } from "./term.ts";

/** 产物根目录（仓库根下）。 / The artifacts root (under the repo root). */
export const ARTIFACTS_DIR = ".sandcastle/artifacts";
/** 清单文件名；自身不进 files。镜像（artifact-mirror.ts）也靠它判断本地是否已有清单。 / The manifest file name; never listed in its own files. The mirror (artifact-mirror.ts) also uses it to tell whether the manifest is already local. */
export const MANIFEST_NAME = "manifest.json";
/** 议题号、产物树里的议题 / 尝试目录、S3 镜像 key 的议题 / 尝试段都得是纯数字，别的当垃圾忽略。 / Issue ids, the tree's issue / attempt directories and a mirror key's issue / attempt segments must be plain digits; anything else is ignored as junk. */
export const DIGITS = /^\d+$/;
/**
 * 交付 ID 必须是单个安全路径段：只许字母数字和 . _ -，且不能是 . 或 ..。事件和状态文件里的 delivery 字段、S3 镜像
 * key 的交付段（桶里的对象名）都没人校验过，而它们会被拼进 store.dir(议题, 交付, 尝试)，带 / 或 .. 就能把尝试目录
 * 指到 root 外。
 * A delivery id must be a single safe path segment: only letters, digits and . _ -, and never . or ... The delivery
 * field in events and state files, and the delivery segment of a mirror key (an object name in the bucket), are both
 * unvalidated and get joined into store.dir(issue, delivery, attempt), where a / or .. could point the attempt
 * directory outside root.
 */
const SAFE_DELIVERY = /^[A-Za-z0-9._-]+$/;
/** 交付 ID 能不能安全拼进产物路径。 / Whether a delivery id can be safely joined into an artifact path. */
export const safeDelivery = (d: string): boolean => SAFE_DELIVERY.test(d) && d !== "." && d !== "..";
const DAY_MS = 24 * 60 * 60 * 1000;

/** 一份产物清单：dir 下每个文件的相对路径、sha256、字节数，加上绑定这次交付的 SHA 证据。 / One artifact manifest: each file's relative path, sha256 and bytes under dir, plus the SHA evidence bound to this delivery. */
export type Manifest = {
  issue: string;
  delivery: string;
  attempt: number;
  /** 清单目录的文件对应的 head SHA（取不到就不带）。 / The head SHA the manifest directory's files correspond to (absent when unreadable). */
  headSha?: string;
  /** 评审通过时的 SHA（评审还没过就不带）。 / The SHA at the passed review (absent before one). */
  reviewedSha?: string;
  /** 验收时（implement 结束）的 HEAD；恢复路径没有，留空。 / HEAD at the browser check (end of implement); left empty on the resume path. */
  browserAt?: string;
  createdAt: string;
  files: { path: string; sha256: string; bytes: number }[];
};

/** buildManifest 的元数据（清单里 files 以外的字段）。 / buildManifest's metadata (the manifest's fields other than files). */
export type ManifestMeta = Omit<Manifest, "files">;

/** 校验结果：失败带一个稳定的英文 reason（进日志，不面向终端排版）。 / The verification result: a failure carries a stable English reason (for logs, not terminal copy). */
export type ManifestCheck = { ok: true } | { ok: false; reason: string };

/**
 * 产物存储：目录布局、清单落盘 / 读回、过期清理。接口可替换（S12 换对象存储时另给一个实现）。
 * Artifact storage: directory layout, manifest persist / read-back, expiry pruning. The interface is swappable (S12's
 * object storage will provide another implementation).
 */
export interface ArtifactStore {
  dir(issue: string, delivery: string, attempt: number): string;
  writeManifest(dir: string, m: Manifest): string;
  readManifest(dir: string): Manifest | null;
  prune(now?: number): string[];
}

/** store.prune 用到的文件操作，注入以便测试；rmSync 带 recursive 才删得了目录（log-rotate 的 PruneFs 删不了）。 / The file operations store.prune uses, injected for testing; rmSync needs recursive to remove directories (log-rotate's PruneFs can't). */
export interface ArtifactFs {
  readdirSync(path: string): string[];
  statSync(path: string): { isDirectory(): boolean; mtimeMs: number };
  rmSync(path: string, options: { recursive: true }): void;
}

// node:fs 的 rmSync 带 force 等可选参数，是 ArtifactFs.rmSync 的超集，直接当默认实现用。
// node:fs's rmSync (with its optional force etc.) is a superset of ArtifactFs.rmSync, so it serves as the default.
const nodeArtifactFs: ArtifactFs = { readdirSync, statSync, rmSync };

/** 一个文件的 sha256（十六进制）。 / A file's sha256 (hex). */
export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fields = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/** 必填字段齐全、可选字段类型对、files 每项三样俱全且路径不越出清单目录，才算一份能用的清单。 / Usable only with every required field present, optional fields well-typed, and each file entry complete with a path that stays inside the manifest's directory. */
function isManifest(v: unknown): v is Manifest {
  const m = fields(v);
  if (m === null) return false;
  if (!isStr(m.issue) || !isStr(m.delivery) || !isNum(m.attempt) || !isStr(m.createdAt)) return false;
  if (!["headSha", "reviewedSha", "browserAt"].every((k) => m[k] === undefined || isStr(m[k]))) return false;
  if (!Array.isArray(m.files)) return false;
  return m.files.every((f) => {
    const x = fields(f);
    // 路径按 / 分段后不允许 ..（清单是外部输入，先校验再用）。 / The path split on / must not contain .. (a manifest is external input; validate before use).
    return x !== null && isStr(x.path) && !x.path.split("/").includes("..") && isStr(x.sha256) && isNum(x.bytes);
  });
}

/**
 * 按码点比较两个路径，让清单行的顺序与 locale 无关地稳定（好 diff）。 / Compare two paths by code point so the
 * manifest's line order is stable regardless of locale (easier to diff).
 */
export function byCodePoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 扫 dir 下所有文件（递归、不含 manifest.json 自身）生成清单：每个文件相对 dir 的路径（/ 分隔）、sha256、字节数。
 * 目录不存在会抛（调用方决定要不要 warn）。
 * Scan every file under dir (recursively, excluding manifest.json itself) into a manifest: each file's path relative
 * to dir (/-separated), sha256 and byte count. A missing directory throws (the caller decides whether to warn).
 */
export function buildManifest(dir: string, meta: ManifestMeta): Manifest {
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = join(d, e.name);
      if (e.isDirectory()) return walk(p);
      return e.isFile() && e.name !== MANIFEST_NAME ? [p] : [];
    });
  const files = walk(dir)
    .map((p) => ({ path: relative(dir, p).split(sep).join("/"), sha256: sha256File(p), bytes: statSync(p).size }))
    .sort((a, b) => byCodePoint(a.path, b.path));
  return { ...meta, files };
}

/**
 * 校验一份清单：清单为 null（缺失 / 解析失败）、某个文件缺失或 sha256 不符都失败。不校验 meta 的 SHA（那只是证据，
 * 见模块头注释）；文件比清单多不判失败（清单只担保它记下的文件）。
 * Verify a manifest: null (missing / unparseable), a missing file, or a sha256 mismatch all fail. The meta SHAs aren't
 * verified (evidence only, see the module header); extra files beyond the manifest don't fail it (it vouches only for
 * what it lists).
 */
export function verifyManifest(dir: string, m: Manifest | null): ManifestCheck {
  if (m === null) return { ok: false, reason: "manifest missing or unreadable" };
  for (const f of m.files) {
    let sha: string;
    try {
      sha = sha256File(join(dir, f.path));
    } catch {
      return { ok: false, reason: `file missing: ${f.path}` };
    }
    if (sha !== f.sha256) return { ok: false, reason: `sha256 mismatch: ${f.path}` };
  }
  return { ok: true };
}

/**
 * 校验失败原因的终端 / 报告文案：reason 本身保持稳定的英文（events.ts 按它归类），给人看时按界面语言翻译前缀，路径原样保留。
 * The terminal / report wording of a failed check: the reason itself stays stable English (events.ts classifies by it); for people,
 * its prefixes are translated to the UI language, with paths kept as they are.
 */
export function checkReasonText(reason: string): string {
  return reason
    .replace(/^manifest sha256 mismatch: /, t("清单本身的 sha256 不符：", "manifest sha256 mismatch: "))
    .replace(/^manifest missing or unreadable/, t("清单缺失或读不出", "manifest missing or unreadable"))
    .replace(/^file missing: /, t("文件缺失：", "file missing: "))
    .replace(/^sha256 mismatch: /, t("sha256 不符（文件被改过）：", "sha256 mismatch: "))
    // 整句替换：这条 reason 不带路径后缀，只换前缀会把英文尾巴留在中文界面里。
    // The whole phrase: this reason carries no path suffix, and replacing only the prefix would leave the English tail in the Chinese interface.
    .replace(/^signature mismatch \(manifest replaced\)/, t("签名不符（清单被换）", "signature mismatch (manifest replaced)"));
}

/**
 * 清单签名判定（#410，#375 决定 1A，inspect 用）：交付记录里的 `sig` / `publicKey` 都缺（旧记录没签）是
 * `"unsigned"`，不算失败；只带一个字段判 `"mismatch"`（旧记录两个都没有，只剩一个只能是记录坏了或被改过，
 * fail-closed）；否则读清单落盘后的原始字节交给 verifyBytes——验不过或读不出是 `"mismatch"`（清单
 * 被换）。只看签名，不重算清单内容；不进 verifyArtifactRefs / resumeMergeVerdict（那是合并判断，签名只进
 * inspect）。
 * The manifest-signature verdict (#410, #375's decision 1A, for inspect): with both `sig` and `publicKey` absent from
 * the delivery record (an old unsigned one) it's `"unsigned"`, never a failure; carrying only one of the two is
 * `"mismatch"` (old records have neither, so a lone field means a broken or tampered record — fail-closed);
 * otherwise the manifest's raw on-disk bytes go to verifyBytes — a failed verification or an unreadable file is `"mismatch"` (the manifest was
 * replaced). It checks the signature only, never recomputes the manifest, and deliberately stays out of
 * verifyArtifactRefs / resumeMergeVerdict (those are merge decisions; the signature feeds inspect alone).
 */
export function manifestSignature(manifestPath: string, ref: { sig?: string; publicKey?: string }): "ok" | "unsigned" | "mismatch" {
  if (ref.sig === undefined && ref.publicKey === undefined) return "unsigned";
  if (ref.sig === undefined || ref.publicKey === undefined) return "mismatch";
  let buf: Buffer;
  try {
    buf = readFileSync(manifestPath);
  } catch {
    return "mismatch";
  }
  return verifyBytes(buf, ref.sig, ref.publicKey) ? "ok" : "mismatch";
}

/**
 * 校验交付状态里记的产物引用（S09c-2，#290，resumeMerging 用）：逐个读清单、比对清单自身的 sha、再校验清单内容
 * （产物文件齐全、sha 相符）。清单不在 manifest 自身的 files 里，所以要单独比它的 sha；任一失败整体失败（ADR 0009：
 * 恢复时宁可多验证一次，也不能把可能损坏的产物当成上次通过的结果）。
 * Verify the artifact references the delivery state records (S09c-2, #290, used by resumeMerging): read each manifest,
 * compare the manifest's own sha, then verify its contents (every artifact file present with a matching sha). A manifest
 * isn't listed in its own files, so its sha is compared separately; any failure fails the whole check (ADR 0009: on a
 * resume, verifying once more beats treating possibly corrupted artifacts as last time's passed result).
 */
export function verifyArtifactRefs(
  refs: { manifestPath: string; sha: string }[],
  store: ArtifactStore = localArtifactStore(process.cwd()),
): ManifestCheck {
  for (const ref of refs) {
    let sha: string;
    try {
      sha = sha256File(ref.manifestPath);
    } catch {
      return { ok: false, reason: `manifest missing or unreadable: ${ref.manifestPath}` };
    }
    if (sha !== ref.sha) return { ok: false, reason: `manifest sha256 mismatch: ${ref.manifestPath}` };
    const dir = dirname(ref.manifestPath);
    const check = verifyManifest(dir, store.readManifest(dir));
    if (!check.ok) return { ok: false, reason: `${check.reason} (${ref.manifestPath})` };
  }
  return { ok: true };
}

/**
 * 恢复合并前的整体判定（S09c-3，#291，resumeMerging 用）：本地交付状态整份丢失（readDeliveryState 返回 null——
 * 换机器、清掉 `.sandcastle/`、升级前就带 merging 的议题）不过关（ADR 0009「本地状态丢失只会触发重新验证，不能让
 * 任何结果被当成通过」）；状态在但没记产物（同机器没做浏览器验收的正常续跑）直接通过；记了产物就按
 * verifyArtifactRefs 校验。
 * The overall verdict before resuming a merge (S09c-3, #291, used by resumeMerging): a wholly missing local delivery
 * state (readDeliveryState returning null — another machine, a wiped `.sandcastle/`, a ticket already labelled merging
 * before the upgrade) fails (ADR 0009: "losing local state may only trigger revalidation; no result may count as
 * passed on the strength of it"); a state with no recorded artifacts (an ordinary same-machine resume without a
 * browser check) passes outright; recorded artifacts go through verifyArtifactRefs.
 */
export function resumeMergeVerdict(
  local: DeliveryState | null,
  store: ArtifactStore = localArtifactStore(process.cwd()),
): ManifestCheck {
  if (local === null) return { ok: false, reason: "local delivery state missing" };
  if (!local.artifacts?.length) return { ok: true };
  return verifyArtifactRefs(local.artifacts, store);
}

/**
 * 本地目录实现（第一版）：目录布局 `<root>/.sandcastle/artifacts/<议题>/<交付>/<尝试>/`，清单用 writeJsonAtomic
 * 原子写；prune 删 mtime 超过 LOG_MAX_AGE_DAYS 的 `<议题>/<交付>` 目录（mtime >= 14 天线算新，照 pruneLogs），
 * 删完空的议题目录也删。返回删掉的路径（相对 artifacts 根）。
 * The local-directory implementation (first version): layout `<root>/.sandcastle/artifacts/<issue>/<delivery>/<attempt>/`,
 * manifests written atomically via writeJsonAtomic; prune removes `<issue>/<delivery>` directories whose mtime is
 * older than LOG_MAX_AGE_DAYS (mtime at or after the 14-day line counts as fresh, following pruneLogs), plus emptied
 * issue directories. It returns the removed paths (relative to the artifacts root).
 */
export function localArtifactStore(root: string, fs: ArtifactFs = nodeArtifactFs): ArtifactStore {
  const base = join(root, ARTIFACTS_DIR);
  return {
    dir: (issue, delivery, attempt) => join(base, issue, delivery, String(attempt)),
    writeManifest: (dir, m) => {
      const path = join(dir, MANIFEST_NAME);
      writeJsonAtomic(path, m);
      return path;
    },
    readManifest: (dir) => {
      try {
        const v: unknown = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), "utf8"));
        return isManifest(v) ? v : null;
      } catch {
        return null;
      }
    },
    prune: (now = Date.now()) => {
      let issues: string[];
      try {
        issues = fs.readdirSync(base);
      } catch (e) {
        // 目录不存在就是没有要清的；别的错误抛给调用方。 / A missing directory simply means nothing to prune; other errors propagate.
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
      const cutoff = now - LOG_MAX_AGE_DAYS * DAY_MS;
      const removed: string[] = [];
      for (const issue of issues) {
        let deliveries: string[];
        try {
          deliveries = fs.readdirSync(join(base, issue));
        } catch {
          continue;
        }
        let left = 0;
        for (const d of deliveries) {
          const dir = join(base, issue, d);
          let st: { isDirectory(): boolean; mtimeMs: number };
          try {
            st = fs.statSync(dir);
          } catch {
            // 列目录之后目录没了（并行的清理刚删掉等）：跳过它。 / The directory vanished after the listing (a parallel prune just removed it): skip it.
            continue;
          }
          if (!st.isDirectory()) continue;
          if (st.mtimeMs >= cutoff) {
            left++;
            continue;
          }
          fs.rmSync(dir, { recursive: true });
          removed.push(`${issue}/${d}`);
        }
        if (left === 0) {
          fs.rmSync(join(base, issue), { recursive: true });
          removed.push(issue);
        }
      }
      return removed;
    },
  };
}
