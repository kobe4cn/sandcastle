// REMOTE_TRANSIENT 的匹配范围：本地 ref 锁冲突（并发 fetch 抢锁）算临时错误重试，被拒类错误不算。
// The match range of REMOTE_TRANSIENT: local ref-lock conflicts (concurrent fetches racing for the lock) retry as
// transient errors; rejection-class errors do not.
import { describe, expect, it } from "vitest";
import { REMOTE_TRANSIENT } from "../src/shell.ts";

// 2026-12-05 调度 26 真实发生的三段报错原文（另一次 fetch 正在更新同一个 ref）。
// The three real error texts from scheduling pass 26 on 2026-12-05 (another fetch updating the same ref).
describe("REMOTE_TRANSIENT 本地 ref 锁冲突 / local ref-lock conflicts", () => {
  it.each([
    ["cannot lock ref", "error: cannot lock ref 'refs/remotes/origin/main': is at 9f2b but expected 4c1d"],
    ["unable to update local ref", " ! 3f9a..c2e1  main -> origin/main  (unable to update local ref)"],
    [
      "ref 的 .lock 已存在 / the ref's .lock already exists",
      "error: Unable to create '/srv/repo/.git/refs/remotes/origin/main.lock': File exists.",
    ],
  ])("识别 %s，按临时错误重试 / matches %s, retries as transient", (_name, text) => {
    expect(REMOTE_TRANSIENT.test(text)).toBe(true);
  });
});

describe("REMOTE_TRANSIENT 被拒类错误不匹配 / rejection-class errors don't match", () => {
  it.each([
    ["non-fast-forward", " ! [rejected] main -> main (non-fast-forward)"],
    ["stale info", " ! [rejected] sandcastle/issue-1 -> sandcastle/issue-1 (stale info)"],
    ["rejected", " ! [rejected] main -> main (fetch first)"],
  ])("%s 照旧立即失败 / %s still fails immediately", (_name, text) => {
    expect(REMOTE_TRANSIENT.test(text)).toBe(false);
  });
});
