// 宿主机基线门（#832）：prep / plan 不建分支、读的是宿主机工作区（本地 HEAD），人在宿主机上切分支很常见，
// 流水线不能依赖宿主机当前在哪个分支。判定抽成纯函数：调度轮取事实（当前分支、快进结果、快进后 HEAD 是否就是 baseRef）交 hostBaseVerdict
// 判可否开工，不可以时 hostGatedPhases 把本轮 prep / plan 关掉并恰好打一次 ⏸ 警告；main.ts 每轮调度与收尾各调一次。
// The host base gate (#832): prep / plan build no branch and read the host's working tree (local HEAD), and humans
// switch branches on the host all the time, so the pipeline mustn't depend on the host's current branch. The verdict is
// a pure function: schedule gathers the facts (current branch, fast-forward result, whether HEAD equals baseRef after it) and hostBaseVerdict decides whether
// prep / plan may run; hostGatedPhases turns a refusal into skipping both for the pass with exactly one ⏸ warning.
// main.ts calls these once per scheduling pass and once more at the end.

import { t } from "./term.ts";

/** 允许 / 暂停的判定结果：不可以时带原因（已按当前终端语言生成，写明分支或带上 git 输出）。 / Allowed or paused; when not allowed, a reason (already localized, naming the branch or carrying git's output). */
export type HostGate = { ok: true } | { ok: false; reason: string };

/**
 * 宿主机可否 prep / plan（#832）：当前分支不是 base（含 detached HEAD 返回的 `HEAD`、rev-parse 失败时的错误文本）
 * → 不可以，原因写明当前分支；在 base 上但快进失败（或没拿到结果）→ 不可以，原因带 git 输出前 300 字；
 * 快进成功但 HEAD 不是 baseRef（本地领先、有未推送提交时 `merge --ff-only` 也退出 0，只提示 Already up to date）
 * → 不可以，原因写明领先或偏离 baseRef；`atBase` 没拿到（rev-parse 失败、没传）同样不可以（fail-closed）；
 * 快进成功且 HEAD 就是 baseRef → 可以。未提交改动不单独判断：本地常改的 `.sandcastle/models.json` 这类不该永远拦住 prep，
 * 只有挡住快进（git 自己拒绝 --ff-only）时才随快进失败拦下。
 * Whether the host may prep / plan (#832): a branch other than base (a detached HEAD's "HEAD", or the error text when
 * rev-parse fails) → not allowed, with the current branch named; on base but the fast-forward failed (or no result was
 * gathered) → not allowed, with the first 300 characters of git's output; the fast-forward succeeded but HEAD isn't
 * baseRef (with unpushed commits `merge --ff-only` still exits 0, just saying Already up to date) → not allowed, saying
 * local base is ahead of or has diverged from baseRef; `atBase` missing (rev-parse failed, not passed) is likewise
 * not allowed (fail-closed); fast-forward succeeded and HEAD is baseRef → allowed. Uncommitted changes aren't judged on their own: local edits like `.sandcastle/models.json` shouldn't
 * block prep forever — only when they block the fast-forward (git refuses --ff-only) do they land in that refusal.
 */
export function hostBaseVerdict(branch: string, base: string, baseRef: string, ff?: { ok: boolean; out: string }, atBase?: boolean): HostGate {
  if (branch !== base) {
    return {
      ok: false,
      reason: t(
        `宿主机当前在 ${branch}，不是 ${base}：prep / plan 会按这个分支的代码写指引`,
        `The host is on ${branch}, not ${base}: prep / plan would write its guide against this branch's code`,
      ),
    };
  }
  if (ff?.ok) {
    if (atBase === true) return { ok: true };
    return {
      ok: false,
      reason: t(
        `本地 ${base} 不在 ${baseRef} 上（领先 ${baseRef}、有未推送提交，或已偏离 ${baseRef}），prep / plan 读到的不是 ${baseRef} 的代码`,
        `Local ${base} isn't at ${baseRef} (ahead of it with unpushed commits, or diverged from it); prep / plan wouldn't read ${baseRef}'s code`,
      ),
    };
  }
  const out = (ff?.out ?? "").slice(0, 300);
  return {
    ok: false,
    reason: t(
      `本地 ${base} 没能快进到 ${baseRef}，prep / plan 会读到旧代码：`,
      `Local ${base} couldn't fast-forward to ${baseRef}; prep / plan would read stale code: `,
    ) + out,
  };
}

/**
 * 基线不可以时本轮 prep / plan 全关（不开工新票），并恰好打一次 ⏸ 警告；可以时两者放行、不打警告。
 * 已在跑的票、恢复 merging、PR 验收、合并不在这个判定里，照常跑。
 * A refusal switches prep / plan off for this pass (no new tickets start) with exactly one ⏸ warning; an allowance
 * turns both on with no warning. Running tickets, merging resumes, PR acceptance and merges aren't governed here
 * and carry on as usual.
 */
export function hostGatedPhases(gate: HostGate, warn: (msg: string) => void): { prep: boolean; plan: boolean } {
  if (gate.ok) return { prep: true, plan: true };
  warn(
    t(
      `  ⏸ ${gate.reason}：本轮暂停 prep / plan，恢复后自动继续`,
      `  ⏸ ${gate.reason}: prep / plan paused this pass; resumes automatically once resolved`,
    ),
  );
  return { prep: false, plan: false };
}
