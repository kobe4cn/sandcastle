// 产物 S3 镜像（S12a，#326）：本地目录仍是工作副本（`ArtifactStore` 接口不动），配了 `artifacts.s3` 时每次写完清单
// 就把该目录 `aws s3 sync` 上去；恢复 merging 时本地目录缺失先拉回来，再照常读清单、verifyManifest（ADR 0009：
// 清单是证据，下载回来的副本同样要过 sha256 校验）。上传 / 下载用宿主机的 aws 命令——不引 AWS SDK，凭据也不进容器
// （ADR 0004）；失败只记终端告警（stderr 先过 redactKnown）不让交付失败，镜像是备份不是门槛。地址按目录相对
// artifacts 根的 `<议题>/<交付>/<尝试>` 拼，不用绝对路径（换主机会对不上）。S3 上的过期副本不由代码删（prune 只删
// 本地），交给桶的生命周期规则。本议题只覆盖恢复 merging 的路径；inspect 的补下载在 #328，report 已接上（经 buildDeliveryIndex 传镜像，#338）。
// The artifact S3 mirror (S12a, #326): the local directory stays the working copy (the `ArtifactStore` interface is
// untouched); with `artifacts.s3` set, every written manifest is followed by an `aws s3 sync` of that directory, and a
// merging resume downloads it back when missing locally before reading the manifest and running verifyManifest as
// usual (ADR 0009: the manifest is evidence, and a downloaded copy goes through the same sha256 check). Uploads and
// downloads use the host's aws command — no AWS SDK dependency and no credentials inside the container (ADR 0004);
// failures only warn on the terminal (stderr through redactKnown first) and never fail a delivery: the mirror is a
// backup, not a gate. Addresses are built from the directory's `<issue>/<delivery>/<attempt>` relative to the
// artifacts root, never from absolute paths (they wouldn't match after a host switch). Expired copies on S3 are left
// to the bucket's lifecycle rules (prune only deletes locally). This ticket covers only the merging-resume path; the
// inspect backfill lives in #328, and report passes the mirror through buildDeliveryIndex (#338).
import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { ARTIFACTS_DIR, DIGITS, MANIFEST_NAME, safeDelivery } from "./artifacts.ts";
import type { Runner } from "./doctor.ts";
import type { S3Config } from "./profile.ts";
import { redactKnown } from "./redact.ts";
import { t } from "./term.ts";
import { trySh } from "./shell.ts";

/** 同步超时：aws s3 sync 在调度循环里同步执行，不能沿用默认的 10 分钟。 / The sync timeout: aws s3 sync runs synchronously in the scheduling loop and can't take the default 10 minutes. */
const SYNC_TIMEOUT_MS = 2 * 60_000;

/**
 * 镜像能力：upload 是写路径用的，交付索引（delivery-index.ts）只取 list / ensureLocal（Pick）。
 * The mirror capability: upload is for the write paths, while the delivery index (delivery-index.ts) takes only
 * list / ensureLocal (Pick).
 */
export type ArtifactMirror = {
  /** 把一个产物目录同步上去（写清单后）。 / Syncs one artifact directory up (after a manifest write). */
  upload(dir: string): void;
  /** 列出 S3 上已有的尝试（key `<议题>/<交付>/<尝试>/manifest.json`；可选按议题收窄）。 / The attempts S3 already holds (keys `<issue>/<delivery>/<attempt>/manifest.json`; optionally narrowed to one ticket). */
  list(issue?: string): { issue: string; delivery: string; attempt: number }[];
  /** 本地没有清单时把一个产物目录拉回来。 / Pulls an artifact directory back when no manifest is present locally. */
  ensureLocal(dir: string): void;
};

/**
 * S3 镜像：upload 把一个产物目录同步上去，ensureLocal 在本地没有清单时把它拉回来，list 用
 * `aws s3 ls --recursive` 列出前缀下已有的尝试（可选按议题收窄）。失败都只告警不抛；前缀下没有对象（退出码非 0、
 * 输出为空）不算失败。
 * The S3 mirror: upload syncs an artifact directory up, ensureLocal pulls one back when no manifest is present
 * locally, and list enumerates via `aws s3 ls --recursive` the attempts a prefix already holds (optionally narrowed to
 * one ticket). Failures only warn and never throw; an empty prefix (non-zero exit, no output) is not a failure.
 */
export function s3Mirror(
  root: string,
  cfg: S3Config,
  run: Runner = (cmd, args) => trySh(cmd, args, SYNC_TIMEOUT_MS),
): ArtifactMirror {
  const base = join(root, ARTIFACTS_DIR);

  /** dir 相对 artifacts 根的 key（`<议题>/<交付>/<尝试>`）；dir 不在根之下时 null（绝对路径换主机会对不上）。 / The key of dir relative to the artifacts root (`<issue>/<delivery>/<attempt>`); null when dir isn't under the root (absolute paths wouldn't match after a host switch). */
  const keyOf = (dir: string): string | null => {
    const rel = relative(base, dir);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
    return rel.split(sep).join("/");
  };

  /** prefix 去掉首尾 /（空串表示桶根）。 / The prefix with leading and trailing slashes stripped (empty means the bucket root). */
  const normPrefix = (): string => cfg.prefix?.replace(/^\/+|\/+$/g, "") ?? "";

  /** dir 对应的 S3 地址（尾斜杠留住，sync 才按目录对待）；不在根之下时 null。 / dir's S3 address (the trailing slash kept so sync treats it as a directory); null when not under the root. */
  const uriOf = (dir: string): string | null => {
    const key = keyOf(dir);
    if (key === null) return null;
    const prefix = normPrefix();
    return `s3://${cfg.bucket}/${prefix ? `${prefix}/` : ""}${key}/`;
  };

  const warn = (message: string, out?: string) => {
    const evidence = out === undefined ? "" : redactKnown(out).trim().split("\n")[0] ?? "";
    console.warn(`  ⠂ ${message}${evidence ? t("：", ": ") + evidence : ""}`);
  };

  const sync = (doing: string, from: string, to: string, dir: string): void => {
    const r = run("aws", ["s3", "sync", from, to, ...(cfg.region ? ["--region", cfg.region] : [])]);
    // 失败不抛（镜像是备份不是门槛）；下载对不存在的前缀也返回 0，成败一律由调用方照常读清单、verifyManifest 判断。
    // A failure never throws (the mirror is a backup, not a gate); a download of a missing prefix also exits 0, so the
    // caller judges everything by reading the manifest and running verifyManifest as usual.
    if (!r.ok) warn(t(`产物 S3 镜像${doing}失败（${dir}）`, `artifact S3 mirror ${doing} failed (${dir})`), r.out);
  };

  return {
    upload(dir: string): void {
      const uri = uriOf(dir);
      if (uri === null) {
        warn(t(`产物目录不在 ${ARTIFACTS_DIR} 之下，跳过 S3 镜像（${dir}）`, `the artifact directory isn't under ${ARTIFACTS_DIR}; skipping the S3 mirror (${dir})`));
        return;
      }
      sync(t("上传", "upload"), dir, uri, dir);
    },
    list(issue?: string) {
      const prefix = normPrefix();
      const uri = `s3://${cfg.bucket}/${prefix ? `${prefix}/` : ""}${issue !== undefined ? `${issue}/` : ""}`;
      const r = run("aws", ["s3", "ls", uri, "--recursive", ...(cfg.region ? ["--region", cfg.region] : [])]);
      // 前缀下没有对象时 aws 退出码非 0、输出为空：和 ensureLocal 的「不存在的前缀也返回 0」一样不算失败，不告警。
      // An empty prefix has aws exit non-zero with no output: not a failure, as with ensureLocal's missing prefix exiting 0 — no warning.
      if (!r.ok && r.out.trim() !== "") {
        warn(t(`产物 S3 镜像列前缀失败（${uri}）`, `artifact S3 mirror failed to list the prefix (${uri})`), r.out);
        return [];
      }
      // 每行取最后一列当 key（带空格的 key 拼不回原样，过不了下面的布局检查，按垃圾丢）。
      // The last column of each line is the key (a key with spaces can't be reassembled and fails the layout check below — junk).
      const out = new Map<string, { issue: string; delivery: string; attempt: number }>();
      for (const line of r.out.split("\n")) {
        let key = line.trim().split(/\s+/).pop() ?? "";
        if (prefix) {
          if (!key.startsWith(`${prefix}/`)) continue;
          key = key.slice(prefix.length + 1);
        }
        // 只认恰好 `<议题>/<交付>/<尝试>/manifest.json` 四段；议题、尝试要纯数字，交付段要能安全拼路径。同一尝试去重。
        // Only exactly the four segments `<issue>/<delivery>/<attempt>/manifest.json` count; issue and attempt must be plain digits and the delivery segment safe to join into a path. Attempts dedupe.
        const segs = key.split("/");
        if (segs.length !== 4 || segs[3] !== MANIFEST_NAME || !DIGITS.test(segs[0]) || !DIGITS.test(segs[2]) || !safeDelivery(segs[1])) continue;
        out.set(segs.join("/"), { issue: segs[0], delivery: segs[1], attempt: Number(segs[2]) });
      }
      return [...out.values()];
    },
    ensureLocal(dir: string): void {
      const uri = uriOf(dir);
      if (uri === null) {
        warn(t(`产物目录不在 ${ARTIFACTS_DIR} 之下，跳过 S3 镜像（${dir}）`, `the artifact directory isn't under ${ARTIFACTS_DIR}; skipping the S3 mirror (${dir})`));
        return;
      }
      if (existsSync(join(dir, MANIFEST_NAME))) return;
      // aws s3 sync 的目标目录得在（不存在的前缀也返回 0，下了空目录回来由清单校验兜底）。
      // aws s3 sync needs its target to exist (a missing prefix also exits 0, and an empty download is caught by the manifest check).
      mkdirSync(dir, { recursive: true });
      sync(t("下载", "download"), uri, dir, dir);
    },
  };
}
