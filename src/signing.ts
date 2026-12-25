// 产物清单的 ed25519 签名（#410，#375 人在评论里决定 1A）：交付落盘清单时用本机密钥签名，`sandpipe inspect`
// 靠它区分「文件被改」（逐文件 sha256 不符）和「清单被换」（签名不符）。私钥在
// `<home>/.config/sandpipe/signing/ed25519.key`（0600、目录 0700），首次需要签名时自动生成、之后复用；公钥和
// 签名随交付记录（`.sandcastle/logs/deliveries/<议题>.json` 的 artifacts 项）保存。私钥绝不能进交付记录、日志或
// 沙箱——签名只发生在宿主机编排进程里（collectBrowserCheck）。只用 node:crypto，不加依赖；密钥轮换和
// Sigstore 不在本议题范围。签名 / 验签是纯函数，密钥目录可注入，测试不写真的 ~/.config。
// Artifact-manifest ed25519 signing (#410, decision 1A from the human comments on #375): the manifest written at
// delivery time is signed with a local key so `sandpipe inspect` can tell "a file was modified" (a per-file sha256
// mismatch) from "the manifest was replaced" (a signature mismatch). The private key lives at
// `<home>/.config/sandpipe/signing/ed25519.key` (0600, directory 0700), generated on first use and reused afterwards;
// the public key and signature travel with the delivery record (the artifacts entries of
// `.sandcastle/logs/deliveries/<issue>.json`). The private key must never enter a delivery record, a log or a
// sandbox — signing happens only in the host-side orchestration process (collectBrowserCheck). node:crypto only, no
// new dependency; key rotation and Sigstore are out of scope. Signing / verifying are pure functions with an
// injectable key directory, so tests never write the real ~/.config.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 私钥文件名（目录由 signingKeyDir 给）。 / The private-key file name (the directory comes from signingKeyDir). */
const KEY_NAME = "ed25519.key";

/** 密钥目录：`<home>/.config/sandpipe/signing`。 / The key directory: `<home>/.config/sandpipe/signing`. */
export function signingKeyDir(home = homedir()): string {
  return join(home, ".config", "sandpipe", "signing");
}

/** 私钥导出公钥 PEM（两条路径——新生成和读回——同一套）。 / Derive the public-key PEM from a private key (one path for both branches — freshly generated and read back). */
const publicKeyPemOf = (privateKey: KeyObject): string => createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();

/**
 * 读回（或首次生成）本机签名密钥：`<dir>/ed25519.key` 不存在就 `generateKeyPairSync("ed25519")` 生成——目录
 * `mkdirSync` 0700、私钥 PEM `writeFileSync` 0600；存在就读回 `createPrivateKey`。公钥 PEM 从私钥导出（两条路径
 * 同源，不会出现写盘的私钥和返回的公钥对不上）。目录可注入（测试传临时目录）。
 * Read back (or generate on first use) this machine's signing key: when `<dir>/ed25519.key` is absent,
 * `generateKeyPairSync("ed25519")` makes one — the directory via `mkdirSync` at 0700, the private-key PEM via
 * `writeFileSync` at 0600; when present it's read back with `createPrivateKey`. The public-key PEM is derived from
 * the private key (both branches share it, so the key on disk always matches the returned public key). The
 * directory is injectable (tests pass a temp directory).
 */
export function loadOrCreateKey(dir: string): { privateKey: KeyObject; publicKeyPem: string } {
  const file = join(dir, KEY_NAME);
  if (existsSync(file)) {
    const privateKey = createPrivateKey(readFileSync(file, "utf8"));
    return { privateKey, publicKeyPem: publicKeyPemOf(privateKey) };
  }
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, pem, { mode: 0o600 });
  return { privateKey, publicKeyPem: publicKeyPemOf(privateKey) };
}

/** 签一段字节的 ed25519 签名（base64；ed25519 的 crypto.sign 算法参数固定传 null）。 / Sign bytes with ed25519 (base64; ed25519's crypto.sign algorithm argument is always null). */
export function signBytes(buf: Buffer, privateKey: KeyObject): string {
  return cryptoSign(null, buf, privateKey).toString("base64");
}

/**
 * 验签：签名或公钥格式坏了（坏 base64、坏 PEM）返回 false、不抛——两者都是交付记录里的外部输入，验不过和
 * 坏数据一律按不通过处理。
 * Verify a signature: a malformed signature or public key (bad base64, bad PEM) returns false without throwing —
 * both are external input from a delivery record, and failing verification and malformed data both count as not
 * passing.
 */
export function verifyBytes(buf: Buffer, sig: string, publicKeyPem: string): boolean {
  try {
    return cryptoVerify(null, buf, createPublicKey(publicKeyPem), Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}
