// limits 命令（#634）：手动查看 / 清除 .sandcastle/logs/limits.json 里的用量限额记录。
// 控制进程等限额时每轮（≤60 秒）重读这个文件（limit-wait.ts 的 sleepUntil recheck、models.ts 的 runWithProfile），
// 所以 clear 之后不用重启，一分钟内就续跑。只读 / 改这一个文件，不连 forge、不加载 main.ts（照 gc / ops 的路）。
// The limits command (#634): manually view / clear the usage-limit records in .sandcastle/logs/limits.json.
// While waiting on a limit the control process rereads that file every round (≤60 s: the sleepUntil recheck in
// limit-wait.ts, runWithProfile in models.ts), so after a clear it resumes within a minute, no restart. It reads /
// changes only this one file; no forge, no main.ts (the same path as gc / ops).
import { clearLimits, readLimits } from "./models.ts";
import { t } from "./term.ts";

/**
 * limits clear 的结果函数（#685）：控制台的 POST /api/limits/clear[/:profile] 和 CLI 的 `sandpipe limits clear`
 * 共用，清法和文案一致。清全部没记录也算 ok:true（提示「没有限额记录」）；清单个没记录 ok:false（CLI 退出码 1）。
 * 成功时的 message 是两行（清了什么 + 控制进程会续跑）用 \n 连接，CLI 原样打印、输出逐字不变。
 * The limits-clear result function (#685): shared by the console's POST /api/limits/clear[/:profile] and the CLI's
 * `sandpipe limits clear`, with the same clearing and copy. Clear-all counts as ok even without records (noting "no
 * limit records"); clearing one profile without a record is ok:false (exit 1 in the CLI). On success the message
 * joins its two lines (what was cleared + the control process resumes) with \n; the CLI prints it verbatim, output
 * unchanged.
 */
export function clearLimitsResult(root: string, name?: string): { ok: boolean; message: string } {
  const resumeHint = t("正在等限额的控制进程一分钟内会续跑，不用重启。", "A control process waiting on the limit resumes within a minute; no restart needed.");
  const cleared = clearLimits(name, root);
  if (name === undefined) {
    if (cleared.length === 0) return { ok: true, message: t("没有限额记录。", "No limit records.") };
    return { ok: true, message: `${t(`已清掉 ${cleared.length} 条限额记录（${cleared.join("、")}）。`, `Cleared ${cleared.length} limit record(s): ${cleared.join(", ")}.`)}\n${resumeHint}` };
  }
  if (cleared.length === 0) return { ok: false, message: t(`档案 ${name} 没有限额记录。`, `Profile ${name} has no limit record.`) };
  return { ok: true, message: `${t(`已清掉档案 ${name} 的限额记录。`, `Cleared the limit record of profile ${name}.`)}\n${resumeHint}` };
}

/**
 * `sandpipe limits [clear [<档案>]]`：无参列出每个档案的恢复时间（和记录时间）并给出清除命令；
 * `clear <档案>` 清一条、`clear` 清全部（判定和文案都在 `clearLimitsResult`，#685 起与控制台共用）；要清的档案
 * 没有记录时提示并退出码 1，别的参数报用法、退出码 1。
 * `sandpipe limits [clear [<profile>]]`: with no arguments lists each profile's reset time (and when it was recorded)
 * plus the clear command; `clear <profile>` removes one record and `clear` removes all (the decision and copy live in
 * `clearLimitsResult`, shared with the console since #685); a profile with no record notes that with exit code 1, and
 * any other arguments print the usage with exit code 1.
 */
export function limits(args: readonly string[], root = process.cwd()): void {
  const [first, second, ...extra] = args;
  if (first === undefined) {
    listLimits(root);
    return;
  }
  if (first !== "clear" || extra.length > 0) {
    console.error(t(`不认识的参数：${args.join(" ")}（用法：sandpipe limits [clear [<档案>]]）`, `Unknown arguments: ${args.join(" ")} (usage: sandpipe limits [clear [<profile>]])`));
    process.exitCode = 1;
    return;
  }
  const r = clearLimitsResult(root, second);
  if (r.ok) console.log(r.message);
  else {
    console.error(r.message);
    process.exitCode = 1;
  }
}

/** 列出限额表：档案、恢复时间（记录时间有就带上），每行带清除命令，最后给清全部的命令。 / List the limits table: profile, reset time (and when recorded, when known), a clear command per line, and the clear-all command at the end. */
function listLimits(root: string): void {
  const all = readLimits(root);
  if (all.size === 0) {
    console.log(t("没有限额记录。", "No limit records."));
    return;
  }
  console.log(t("限额记录（档案 / 恢复时间）：", "Limit records (profile / reset time):"));
  for (const [name, { until, at }] of all) {
    // 记录时间（at）旧数字格式的条目没有（ADR 0013）。 / Entries from the old numeric format carry no recording time (ADR 0013).
    const recorded = at === undefined ? "" : t(`，记录于 ${new Date(at).toLocaleString()}`, `, recorded ${new Date(at).toLocaleString()}`);
    console.log(`  ${name}  ${t("恢复于", "resets")} ${new Date(until).toLocaleString()}${recorded}`);
    console.log(`    sandpipe limits clear ${name}`);
  }
  console.log(t("清全部：sandpipe limits clear", "Clear them all: sandpipe limits clear"));
}
