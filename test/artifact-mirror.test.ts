// 产物 S3 镜像（S12a，#326）：aws s3 sync 上传 / 缺失时下载的命令参数、失败不抛、告警脱敏、下载回来照常校验清单；
// list 列前缀的参数与 key 解析（#343）。
// Artifact S3 mirror (S12a, #326): the aws s3 sync upload / download-on-missing command arguments, never throwing on
// failure, redacted warnings, and the downloaded copy still going through manifest verification; list's prefix listing
// arguments and key parsing (#343).
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildManifest, localArtifactStore, verifyManifest } from "../src/artifacts.ts";
import { s3Mirror } from "../src/artifact-mirror.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import type { Runner } from "../src/doctor.ts";

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-mirror-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  resetSecretsForTest();
  vi.restoreAllMocks();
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
  return dir;
};
const META = {
  issue: "326",
  delivery: "326-20261130030009",
  attempt: 2,
  createdAt: "2026-11-30T00:00:00.000Z",
};
/** 记录调用并可选执行副作用的假 runner。 / A fake runner recording calls, with an optional side effect. */
const recording = (effect?: () => void) => {
  const calls: [string, string[]][] = [];
  const run: Runner = (cmd, args) => {
    calls.push([cmd, args]);
    effect?.();
    return { ok: true, out: "" };
  };
  return { calls, run };
};

describe("s3Mirror", () => {
  it("upload：同步该目录到 s3://<bucket>/<议题>/<交付>/<尝试>/，无 prefix / region 时不带多余参数", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("326", "326-20261130030009", 2));
    const { calls, run } = recording();
    s3Mirror(root, { bucket: "artifacts" }, run).upload(dir);
    expect(calls).toEqual([["aws", ["s3", "sync", dir, "s3://artifacts/326/326-20261130030009/2/"]]]);
  });

  it("upload：prefix 去掉首尾 /，配了 region 才追加 --region，空 prefix 不留 //", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("326", "326-20261130030009", 2));
    const withPrefix = recording();
    s3Mirror(root, { bucket: "artifacts", prefix: "/prod//", region: "us-east-1" }, withPrefix.run).upload(dir);
    expect(withPrefix.calls).toEqual([
      ["aws", ["s3", "sync", dir, "s3://artifacts/prod/326/326-20261130030009/2/", "--region", "us-east-1"]],
    ]);
    const emptyPrefix = recording();
    s3Mirror(root, { bucket: "artifacts", prefix: "" }, emptyPrefix.run).upload(dir);
    expect(emptyPrefix.calls[0]![1][3]).toBe("s3://artifacts/326/326-20261130030009/2/");
  });

  it("dir 不在 artifacts 根之下：跳过并告警，不跑 aws", () => {
    const root = tmp();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { calls, run } = recording();
    s3Mirror(root, { bucket: "artifacts" }, run).upload(join(root, "elsewhere", "326"));
    s3Mirror(root, { bucket: "artifacts" }, run).ensureLocal(join(root, "elsewhere", "326"));
    expect(calls).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("ensureLocal：清单已在时不下载", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("326", "326-20261130030009", 2));
    store.writeManifest(dir, buildManifest(dir, META));
    const { calls, run } = recording();
    s3Mirror(root, { bucket: "artifacts" }, run).ensureLocal(dir);
    expect(calls).toEqual([]);
  });

  it("ensureLocal：本地缺失时从 S3 地址同步回目录（region 追加）", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = store.dir("326", "326-20261130030009", 2);
    const { calls, run } = recording();
    s3Mirror(root, { bucket: "artifacts", prefix: "prod", region: "us-east-1" }, run).ensureLocal(dir);
    expect(calls).toEqual([["aws", ["s3", "sync", "s3://artifacts/prod/326/326-20261130030009/2/", dir, "--region", "us-east-1"]]]);
  });

  it("上传或下载失败不抛错，只告警，且 stderr 先脱敏再打印", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("326", "326-20261130030009", 2));
    registerSecret("AKIAIOSFODNN7EXAMPLE");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing: Runner = () => ({ ok: false, out: "upload failed: AKIAIOSFODNN7EXAMPLE" });
    expect(() => s3Mirror(root, { bucket: "artifacts" }, failing).upload(dir)).not.toThrow();
    expect(() => s3Mirror(root, { bucket: "artifacts" }, failing).ensureLocal(dir)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.flat().join("\n")).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(warn.mock.calls.flat().join("\n")).toContain("***");
  });

  it("下载回来后照常校验：文件原样时 verifyManifest 通过，改一个字节后失败", () => {
    const root = tmp();
    const store = localArtifactStore(root);
    const dir = stocked(store.dir("326", "326-20261130030009", 2));
    store.writeManifest(dir, buildManifest(dir, META));
    // 「远端」副本：上传前整个目录拷走，本地删掉模拟换主机后的缺失。
    // The "remote" copy: taken before the upload, with the local directory removed to simulate the loss after a host switch.
    const remote = join(root, "remote");
    cpSync(dir, remote, { recursive: true });
    rmSync(dir, { recursive: true });
    const copyBack: Runner = (cmd) => {
      if (cmd === "aws") {
        // ensureLocal 先 mkdir 了空目录，删掉再整体拷，免得远端变成它的子目录。
        // ensureLocal has mkdir'd an empty directory; remove it and copy as a whole so the remote doesn't land inside it.
        rmSync(dir, { recursive: true, force: true });
        cpSync(remote, dir, { recursive: true });
      }
      return { ok: true, out: "" };
    };
    s3Mirror(root, { bucket: "artifacts" }, copyBack).ensureLocal(dir);
    expect(verifyManifest(dir, store.readManifest(dir))).toEqual({ ok: true });

    rmSync(dir, { recursive: true });
    const tampered: Runner = (cmd) => {
      if (cmd === "aws") {
        rmSync(dir, { recursive: true, force: true });
        cpSync(remote, dir, { recursive: true });
        writeFileSync(join(dir, "RESULT.md"), "tampered");
      }
      return { ok: true, out: "" };
    };
    s3Mirror(root, { bucket: "artifacts" }, tampered).ensureLocal(dir);
    expect(verifyManifest(dir, store.readManifest(dir))).toMatchObject({ ok: false, reason: "sha256 mismatch: RESULT.md" });
  });

  it("list：无 prefix / region 时只带 --recursive，带 prefix 和 region 时照加，空 prefix 不留 //", () => {
    const root = tmp();
    const bare = recording();
    s3Mirror(root, { bucket: "artifacts" }, bare.run).list("326");
    expect(bare.calls).toEqual([["aws", ["s3", "ls", "s3://artifacts/326/", "--recursive"]]]);
    const withPrefix = recording();
    s3Mirror(root, { bucket: "artifacts", prefix: "/prod//", region: "us-east-1" }, withPrefix.run).list();
    expect(withPrefix.calls).toEqual([["aws", ["s3", "ls", "s3://artifacts/prod/", "--recursive", "--region", "us-east-1"]]]);
    const emptyPrefix = recording();
    s3Mirror(root, { bucket: "artifacts", prefix: "" }, emptyPrefix.run).list();
    expect(emptyPrefix.calls[0]![1][2]).toBe("s3://artifacts/");
  });

  it("list：取每行最后一列、剥掉 prefix，只认 <议题>/<交付>/<尝试>/manifest.json，同一尝试去重", () => {
    const root = tmp();
    const out = [
      "2026-11-30 03:00:09        123 prod/326/326-20261130030009/2/manifest.json",
      "2026-11-30 03:00:10         45 prod/326/326-20261130030009/2/RESULT.md",
      "2026-11-30 03:00:11         12 prod/326/326-20261130030009/2/shots/01-login.png",
      "2026-11-30 03:00:12        123 prod/326/326-20261130030009/2/manifest.json",
      "2026-11-30 03:00:13        123 prod/326/326-20261130030010/1/manifest.json",
    ].join("\n");
    const run: Runner = () => ({ ok: true, out });
    expect(s3Mirror(root, { bucket: "artifacts", prefix: "prod" }, run).list("326")).toEqual([
      { issue: "326", delivery: "326-20261130030009", attempt: 2 },
      { issue: "326", delivery: "326-20261130030010", attempt: 1 },
    ]);
  });

  it("list：议题或尝试不是纯数字、交付 ID 带 .. 或 / 的 key 丢掉", () => {
    const root = tmp();
    const out = [
      "2026-11-30 03:00:09        123 abc/326-20261130030009/2/manifest.json",
      "2026-11-30 03:00:10        123 326/326-20261130030009/x/manifest.json",
      "2026-11-30 03:00:11        123 326/../2/manifest.json",
      "2026-11-30 03:00:12        123 326/a/b/2/manifest.json",
      "2026-11-30 03:00:13        123 326/326-20261130030009/2/other.json",
      "2026-11-30 03:00:14        123 326/326-20261130030009/2/manifest.json",
    ].join("\n");
    const run: Runner = () => ({ ok: true, out });
    expect(s3Mirror(root, { bucket: "artifacts" }, run).list("326")).toEqual([
      { issue: "326", delivery: "326-20261130030009", attempt: 2 },
    ]);
  });

  it("list：aws 失败只告警、返回空数组，stderr 先脱敏再打印", () => {
    const root = tmp();
    registerSecret("AKIAIOSFODNN7EXAMPLE");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing: Runner = () => ({ ok: false, out: "list failed: AKIAIOSFODNN7EXAMPLE" });
    expect(s3Mirror(root, { bucket: "artifacts" }, failing).list("326")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join("\n")).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(warn.mock.calls.flat().join("\n")).toContain("***");
  });

  it("list：前缀下没有对象（退出码非 0、输出为空）不告警，返回空数组", () => {
    const root = tmp();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const run: Runner = () => ({ ok: false, out: "" });
    expect(s3Mirror(root, { bucket: "artifacts" }, run).list("326")).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
