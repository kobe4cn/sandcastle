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
 * `sandpipe limits [clear [<档案>]]`：无参列出每个档案的恢复时间（和记录时间）并给出清除命令；
 * `clear <档案>` 清一条、`clear` 清全部（clearLimits）；要清的档案没有记录时提示并退出码 1，别的参数报用法、退出码 1。
 * `sandpipe limits [clear [<profile>]]`: with no arguments lists each profile's reset time (and when it was recorded)
 * plus the clear command; `clear <profile>` removes one record and `clear` removes all (clearLimits); a profile with no
 * record notes that with exit code 1, and any other arguments print the usage with exit code 1.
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
  const cleared = clearLimits(second, root);
  if (second === undefined) {
    if (cleared.length === 0) {
      console.log(t("没有限额记录。", "No limit records."));
      return;
    }
    console.log(t(`已清掉 ${cleared.length} 条限额记录（${cleared.join("、")}）。`, `Cleared ${cleared.length} limit record(s): ${cleared.join(", ")}.`));
  } else {
    if (cleared.length === 0) {
      console.error(t(`档案 ${second} 没有限额记录。`, `Profile ${second} has no limit record.`));
      process.exitCode = 1;
      return;
    }
    console.log(t(`已清掉档案 ${second} 的限额记录。`, `Cleared the limit record of profile ${second}.`));
  }
  console.log(t("正在等限额的控制进程一分钟内会续跑，不用重启。", "A control process waiting on the limit resumes within a minute; no restart needed."));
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
