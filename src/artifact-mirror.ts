// 产物 S3 镜像（S12a，#326）：本地目录仍是工作副本（`ArtifactStore` 接口不动），配了 `artifacts.s3` 时每次写完清单
// 就把该目录 `aws s3 sync` 上去；恢复 merging 时本地目录缺失先拉回来，再照常读清单、verifyManifest（ADR 0009：
// 清单是证据，下载回来的副本同样要过 sha256 校验）。上传 / 下载用宿主机的 aws 命令——不引 AWS SDK，凭据也不进容器
// （ADR 0004）；失败只记终端告警（stderr 先过 redactKnown）不让交付失败，镜像是备份不是门槛。地址按目录相对
// artifacts 根的 `<票>/<交付>/<尝试>` 拼，不用绝对路径（换主机会对不上）。S3 上的过期副本不由代码删（prune 只删
// 本地），交给桶的生命周期规则。本票只覆盖恢复 merging 的路径；inspect 的补下载在 #328，report 的在 #338。
// The artifact S3 mirror (S12a, #326): the local directory stays the working copy (the `ArtifactStore` interface is
// untouched); with `artifacts.s3` set, every written manifest is followed by an `aws s3 sync` of that directory, and a
// merging resume downloads it back when missing locally before reading the manifest and running verifyManifest as
// usual (ADR 0009: the manifest is evidence, and a downloaded copy goes through the same sha256 check). Uploads and
// downloads use the host's aws command — no AWS SDK dependency and no credentials inside the container (ADR 0004);
// failures only warn on the terminal (stderr through redactKnown first) and never fail a delivery: the mirror is a
// backup, not a gate. Addresses are built from the directory's `<issue>/<delivery>/<attempt>` relative to the
// artifacts root, never from absolute paths (they wouldn't match after a host switch). Expired copies on S3 are left
// to the bucket's lifecycle rules (prune only deletes locally). This ticket covers only the merging-resume path; the
// inspect backfill lives in #328, report's in #338.
import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { ARTIFACTS_DIR, MANIFEST_NAME } from "./artifacts.ts";
import type { Runner } from "./doctor.ts";
import type { S3Config } from "./profile.ts";
import { redactKnown } from "./redact.ts";
import { t } from "./term.ts";
import { trySh } from "./shell.ts";

/** 同步超时：aws s3 sync 在调度循环里同步执行，不能沿用默认的 10 分钟。 / The sync timeout: aws s3 sync runs synchronously in the scheduling loop and can't take the default 10 minutes. */
const SYNC_TIMEOUT_MS = 2 * 60_000;

/**
 * S3 镜像：upload 把一个产物目录同步上去，ensureLocal 在本地没有清单时把它拉回来。两者的失败都只告警不抛。
 * The S3 mirror: upload syncs an artifact directory up, ensureLocal pulls it back when no manifest is present locally.
 * Failures of either only warn and never throw.
 */
export function s3Mirror(
  root: string,
  cfg: S3Config,
  run: Runner = (cmd, args) => trySh(cmd, args, SYNC_TIMEOUT_MS),
): { upload(dir: string): void; ensureLocal(dir: string): void } {
  const base = join(root, ARTIFACTS_DIR);

  /** dir 相对 artifacts 根的 key（`<票>/<交付>/<尝试>`）；dir 不在根之下时 null（绝对路径换主机会对不上）。 / The key of dir relative to the artifacts root (`<issue>/<delivery>/<attempt>`); null when dir isn't under the root (absolute paths wouldn't match after a host switch). */
  const keyOf = (dir: string): string | null => {
    const rel = relative(base, dir);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
    return rel.split(sep).join("/");
  };

  /** dir 对应的 S3 地址（尾斜杠留住，sync 才按目录对待）；不在根之下时 null。 / dir's S3 address (the trailing slash kept so sync treats it as a directory); null when not under the root. */
  const uriOf = (dir: string): string | null => {
    const key = keyOf(dir);
    if (key === null) return null;
    const prefix = cfg.prefix?.replace(/^\/+|\/+$/g, "") ?? "";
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
