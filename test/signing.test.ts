// 产物清单 ed25519 签名（#410，#375 决定 1A）：本机密钥的生成（0600 私钥、0700 目录）与复用、签名 / 验签的
// 纯函数往返；密钥目录全部用临时目录注入，绝不写真的 ~/.config。
// Artifact-manifest ed25519 signing (#410, #375's decision 1A): local-key generation (0600 private key, 0700
// directory) and reuse, and the sign / verify pure-function round trip; every key directory is an injected temp
// directory — the real ~/.config is never written.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateKey, signBytes, signingKeyDir, verifyBytes } from "../src/signing.ts";

const dirs: string[] = [];
/** 建临时目录（当密钥目录用），会话结束时统一清理。 / Make a temp directory (used as the key directory), cleaned up together at the end of the session. */
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "signing-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

describe("signing（#410）", () => {
  it("signingKeyDir 是 <home>/.config/sandpipe/signing；不传 home 用本机 homedir（验收标准 1）", () => {
    expect(signingKeyDir("/home/u")).toBe(join("/home/u", ".config", "sandpipe", "signing"));
    expect(signingKeyDir()).toBe(join(process.env.HOME ?? "", ".config", "sandpipe", "signing"));
  });

  it("首次签名生成 ed25519 密钥：私钥文件 0600、目录 0700；第二次 loadOrCreateKey 复用同一把（公钥一致）（验收标准 1）", () => {
    const dir = join(tmp(), "signing");
    const first = loadOrCreateKey(dir);
    expect(statSync(join(dir, "ed25519.key")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, "ed25519.key"), "utf8")).toContain("PRIVATE KEY");
    const second = loadOrCreateKey(dir);
    expect(second.publicKeyPem).toBe(first.publicKeyPem);
  });

  it("signBytes / verifyBytes 往返：原字节验过、改一个字节验不过（验收标准 1）", () => {
    const { privateKey, publicKeyPem } = loadOrCreateKey(join(tmp(), "signing"));
    const buf = Buffer.from('{"files":[{"path":"RESULT.md"}]}\n');
    const sig = signBytes(buf, privateKey);
    expect(verifyBytes(buf, sig, publicKeyPem)).toBe(true);
    expect(verifyBytes(Buffer.from('{"files":[{"path":"RESULT.md"}]}\r\n'), sig, publicKeyPem)).toBe(false);
  });

  it("坏签名 / 坏公钥返回 false 不抛（验收标准 1）", () => {
    const { privateKey, publicKeyPem } = loadOrCreateKey(join(tmp(), "signing"));
    const buf = Buffer.from("manifest bytes");
    const sig = signBytes(buf, privateKey);
    expect(verifyBytes(buf, "!!!not-base64!!!", publicKeyPem)).toBe(false);
    expect(verifyBytes(buf, sig, "not a pem")).toBe(false);
    // 坏公钥配上好签名也一样：验签的输入是外部数据（交付记录里的 publicKey），坏了按验不过算、不抛。
    // A bad public key with a good signature is the same: verify's inputs are external data (publicKey from the delivery record); broken ones count as failing, never a throw.
    expect(verifyBytes(buf, Buffer.from("x").toString("base64"), "-----BEGIN PUBLIC KEY-----\ngarbage\n-----END PUBLIC KEY-----\n")).toBe(false);
  });
});
