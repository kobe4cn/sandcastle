// 宿主机基线门（#832）：prep / plan 读的是宿主机工作区（本地 HEAD），宿主机不在 base 分支（含 detached HEAD、
// rev-parse 失败的错误文本）或本地 base 快进不到 baseRef、快进后 HEAD 仍不在 baseRef 上（本地领先）时不可以开工——本轮 prep / plan 暂停、不开工新票，
// 已在跑的票不受影响；可以时零警告。未提交改动不单独判：只有挡住快进（git 自己拒绝 --ff-only）才算。
// The host base gate (#832): prep / plan read the host's working tree (local HEAD); when the host isn't on the base
// branch (a detached HEAD or a failed rev-parse included) or local base can't fast-forward to baseRef, or HEAD still isn't at baseRef afterwards (local ahead), prep / plan
// pause for the pass without starting tickets while running tickets are unaffected; when allowed, no warnings.
// Uncommitted changes aren't judged on their own: only when they block the fast-forward (git refuses --ff-only).
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostBaseVerdict, hostGatedPhases } from "../src/host-base.ts";
import { setTermLanguage } from "../src/term.ts";

afterEach(() => setTermLanguage("zh", {}));

describe("宿主机基线门（#832）", () => {
  it("在别的分支 → 不可以，原因写明当前分支；detached HEAD 的 HEAD、rev-parse 失败的错误文本同样拦下", () => {
    const v = hostBaseVerdict("dev-feature", "main", "origin/main");
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain("dev-feature");
    expect(hostBaseVerdict("HEAD", "main", "origin/main").ok).toBe(false); // detached HEAD / a detached HEAD
    expect(hostBaseVerdict("fatal: not a git repository", "main", "origin/main").ok).toBe(false); // rev-parse 失败 / rev-parse failed
  });

  it("在 main 上快进成功且 HEAD 就是 baseRef → 可以", () => {
    expect(hostBaseVerdict("main", "main", "origin/main", { ok: true, out: "" }, true)).toEqual({ ok: true });
    expect(hostBaseVerdict("master", "master", "origin/master", { ok: true, out: "Already up to date." }, true)).toEqual({ ok: true });
  });

  it("快进成功但 HEAD 不在 baseRef 上（本地领先、有未推送提交，merge --ff-only 也退出 0）→ 不可以，原因写明 baseRef", () => {
    const v = hostBaseVerdict("main", "main", "origin/main", { ok: true, out: "Already up to date." }, false);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain("origin/main");
  });

  it("快进成功但没拿到「HEAD 是否在 baseRef 上」（rev-parse 失败、没传）→ 不可以（fail-closed）", () => {
    expect(hostBaseVerdict("main", "main", "origin/main", { ok: true, out: "" }).ok).toBe(false);
    expect(hostBaseVerdict("main", "main", "origin/main", { ok: true, out: "" }, undefined).ok).toBe(false);
  });

  it("在 main 上快进失败 → 不可以，原因带 git 输出且截到 300 字（400 字输出只留前 300）", () => {
    const out = "CONFLICT (content): Merge conflict in a.ts".padEnd(400, "x");
    const v = hostBaseVerdict("main", "main", "origin/main", { ok: false, out });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).toContain(out.slice(0, 300));
      expect(v.reason).not.toContain(out); // 超出的 100 字被截掉 / the extra 100 characters are clipped
    }
  });

  it("未提交改动挡住快进 = 快进失败，同样暂停；快进成功时未提交改动本身不暂停（本地 models.json 这类照常 prep）", () => {
    // .sandcastle/models.json 这类本地改动通常不挡快进 → 可以照常。 / Local edits like .sandcastle/models.json usually don't block the fast-forward → prep carries on.
    expect(hostBaseVerdict("main", "main", "origin/main", { ok: true, out: "" }, true).ok).toBe(true);
    // 挡住快进的未提交改动：git 自己拒绝，按快进失败拦下。 / Uncommitted changes blocking the fast-forward: git refuses, so it lands on the ff-failure case.
    const v = hostBaseVerdict("main", "main", "origin/main", { ok: false, out: "error: Your local changes to the following files would be overwritten by merge" });
    expect(v.ok).toBe(false);
  });

  it("在 main 上但拿不到快进结果（没给 ff）→ 不可以（fail-closed）", () => {
    expect(hostBaseVerdict("main", "main", "origin/main").ok).toBe(false);
  });

  it("调度级：不可以时 prep / plan 都停、恰好打一次 ⏸ 警告（含「暂停」），按 if (phases.prep) 的写法不会调用 prep", () => {
    const warn = vi.fn();
    const prep = vi.fn();
    const phases = hostGatedPhases(hostBaseVerdict("dev-feature", "main", "origin/main"), warn);
    expect(phases).toEqual({ prep: false, plan: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("暂停");
    if (phases.prep) prep(); // schedule() 的写法：候选为空、循环零次，这里对应不调用 / schedule's shape: empty candidates, zero loop runs
    expect(prep).not.toHaveBeenCalled();
  });

  it("可以时 prep / plan 都放行、零警告", () => {
    const warn = vi.fn();
    const phases = hostGatedPhases(hostBaseVerdict("main", "main", "origin/main", { ok: true, out: "" }, true), warn);
    expect(phases).toEqual({ prep: true, plan: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("英文文案：setTermLanguage('en') 后原因写明分支、暂停警告含 paused（afterEach 还原中文）", () => {
    setTermLanguage("en", {});
    const warn = vi.fn();
    const v = hostBaseVerdict("dev-feature", "main", "origin/main");
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain("not main");
    hostGatedPhases(v, warn);
    expect(warn.mock.calls[0]?.[0]).toContain("paused");
  });
});
