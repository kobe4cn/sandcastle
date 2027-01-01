// 工厂总览（一）#1318：本机项目登记文件与维护它的 sandpipe projects 子命令。登记文件是「工厂总览」（父议题 #1309）
// 的数据源：本议题只做 CLI（可演示入口），总览数据层（#1321）与页面入口（#1322）接上——它们 import
// projectsFile / readProjects / ProjectEntry，签名不要改。只读 / 改这一个文件，不连 forge、不加载 main.ts
// （照 limits 的路）；读失败按结构坏处理、报错不覆盖（fail-closed），写入走 writeJsonAtomic 原子改名。登记与比对都按
// 真实路径（#1397，见 canonical）：同一个目录经符号链接、或 macOS 上 /var 与 /private/var 两种写法，只算一条。
// Factory overview (1) #1318: the local project registry and the sandpipe subcommands maintaining it. The registry
// feeds the "factory overview" (parent #1309); this ticket ships the CLI only (the demoable entry) — the overview's
// data layer (#1321) and page entry (#1322) come next, and they import projectsFile / readProjects / ProjectEntry,
// so keep those signatures. It touches only this one file, no forge and no main.ts (the limits path); an unreadable
// file counts as malformed and errors out without being overwritten (fail-closed), while writes go through
// writeJsonAtomic's atomic rename. Paths are registered and compared by their real path (#1397, see canonical): one
// directory reached through a symlink, or spelled both /var and /private/var on macOS, counts as a single row.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { writeJsonAtomic } from "./delivery-state.ts";
import { CONFIG_FILE } from "./profile.ts";
import { t } from "./term.ts";

/**
 * 登记文件路径：`$XDG_CONFIG_HOME/sandpipe/projects.json`，没设（空串视同没设）回 `~/.config/sandpipe/projects.json`。
 * The registry file: `$XDG_CONFIG_HOME/sandpipe/projects.json`, or `~/.config/sandpipe/projects.json` when unset
 * (an empty string counts as unset).
 */
export function projectsFile(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "sandpipe", "projects.json");
}

/** 登记文件的一条：绝对路径 + 可选显示名。 / One registry row: an absolute path plus an optional display name. */
export type ProjectEntry = { path: string; name?: string };

/**
 * 单文件字节上限：登记文件只是个路径清单，超过 1 MB 只可能是写坏了（或被塞了别的东西），按坏文件处理，
 * 不读内容。 / The per-file byte cap: the registry is a plain path list, so anything over 1 MB can only be a
 * corrupted write (or something else stuffed in) — treat it as malformed without reading the content.
 */
const MAX_BYTES = 1024 * 1024;

/**
 * 读登记文件：不存在按空列表；JSON 坏、不是数组、项既非非空字符串也非带非空字符串 path 的对象（name 有就必是
 * 字符串）、文件超过 1 MB，都返回 ok:false 且 error 是可直接打印的一句——调用方必须停下来报错，绝不能把读失败
 * 当空表继续写（那会顶掉原文件）。字符串项当作 path（手工编辑的兼容写法）。
 * Reads the registry: a missing file counts as an empty list; bad JSON, a non-array, an item that is neither a
 * non-empty string nor an object with a non-empty string path (a present name must be a string too), or a file over
 * 1 MB all return ok:false with a printable one-line error — the caller must stop and report, never treating a read
 * failure as an empty table to write over (that would clobber the original file). A string item counts as the path
 * (a hand-edited shorthand).
 */
export function readProjects(file: string): { ok: true; list: ProjectEntry[] } | { ok: false; error: string } {
  let text: string;
  try {
    if (statSync(file).size > MAX_BYTES)
      return { ok: false, error: t(`登记文件超过 1 MB，拒绝读取：${file}`, `The registry file is over 1 MB; refusing to read it: ${file}`) };
    text = readFileSync(file, "utf8");
  } catch (e) {
    // ENOENT 是「还没登记过」，其他读失败（权限等）按坏文件走 fail-closed。 / ENOENT means "nothing registered yet"; any other read failure (permissions and the like) follows the malformed-file fail-closed path.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, list: [] };
    return { ok: false, error: t(`读不了登记文件：${file}`, `Cannot read the registry file: ${file}`) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: t(`登记文件不是合法 JSON：${file}`, `The registry file is not valid JSON: ${file}`) };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: t(`登记文件应该是一个 JSON 数组：${file}`, `The registry file should be a JSON array: ${file}`) };
  const list: ProjectEntry[] = [];
  for (const [i, item] of parsed.entries()) {
    if (typeof item === "string") {
      if (item === "") return { ok: false, error: t(`登记文件第 ${i + 1} 项是空字符串：${file}`, `Item ${i + 1} of the registry file is an empty string: ${file}`) };
      list.push({ path: item });
      continue;
    }
    const obj = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
    if (obj === null || typeof obj.path !== "string" || obj.path === "" || (obj.name !== undefined && typeof obj.name !== "string"))
      return { ok: false, error: t(`登记文件第 ${i + 1} 项结构不对（应为字符串或 { "path": …, "name"?: … }）：${file}`, `Item ${i + 1} of the registry file is malformed (expected a string or { "path": …, "name"?: … }): ${file}`) };
    list.push(obj.name === undefined ? { path: obj.path } : { path: obj.path, name: obj.name });
  }
  return { ok: true, list };
}

/**
 * 「sandpipe 项目」的判断标准：目录下有 `.sandcastle/sandcastle.config.ts`。不认 SANDCASTLE_PROJECT_DIR——那是
 * 各项目自己的运行时环境变量，登记表登记的是磁盘上的目录。
 * What makes a "sandpipe project": the directory has `.sandcastle/sandcastle.config.ts`. SANDCASTLE_PROJECT_DIR does
 * not count — that is each project's own runtime variable, while the registry lists directories on disk.
 */
export function isSandpipeProject(dir: string): boolean {
  return existsSync(join(dir, ".sandcastle", CONFIG_FILE));
}

/** 子命令用法行（报错文案共用，与 cli-args.ts 的规格一致）。 / The subcommand usage line (shared by error messages, matching the cli-args.ts spec). */
const USAGE = "sandpipe projects add <路径> [--name <显示名>] | remove <路径> | list";
const USAGE_EN = "sandpipe projects add <path> [--name <display name>] | remove <path> | list";

/** 报一句错并置退出码 1（不抛——cli.ts 的 catch 会打堆栈提示，这里的错都是预期内的用法 / 数据问题）。 / Print one error and set exit code 1 (no throw — cli.ts's catch would add the stack hint; every error here is an expected usage / data problem). */
const fail = (zh: string, en: string): void => {
  console.error(t(zh, en));
  process.exitCode = 1;
};

/**
 * 登记与比对用的路径（#1397）：先 resolve，路径存在就取真实路径（符号链接解析掉，macOS 的 `/var` 回到 `/private/var`）。
 * 取不到真实路径——路径不存在、没权限、链接成环、刚被删——都退回 resolve 的结果：登记文件里的路径是不可信输入，一条坏路径
 * 只影响它自己的比对，不能让整个 add / remove 抛异常。
 * The path used for registering and comparing (#1397): resolve first, then the real path when the path exists (symlinks
 * resolved; macOS's `/var` comes back as `/private/var`). When the real path cannot be had — the path is missing,
 * unreadable, in a symlink loop, or just deleted — fall back to the resolved one: registry paths are untrusted input,
 * so one bad path only affects its own comparison and must not throw out of add / remove.
 */
export function canonical(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

/**
 * 登记表里的一条与用户给的路径是不是同一个目录（#1397）：两边各取「resolve 后的写法」与「真实路径」，有交集就算同一条。
 * 条目这边也要解析：#1397 之前的登记文件存的是没解析过的写法（`/var/x`、经软链接的路径），要跟现在的真实路径对得上；
 * 目录已经不在时两边都退回 resolve 的结果，照旧能 remove。旧文件里同一个目录存成两条的，remove 一次都删掉。
 * Whether a registry row and the user's path are the same directory (#1397): each side yields its resolved spelling and
 * its real path, and any overlap counts as the same row. The row side is resolved too: registries written before
 * #1397 hold the unresolved spelling (`/var/x`, a path through a symlink) and must match today's real path; once the
 * directory is gone both sides fall back to the resolved spelling, so remove keeps working. A registry that already
 * holds the same directory twice loses both rows on one remove.
 */
export function sameProject(entryPath: string, target: string): boolean {
  const entry = [resolve(entryPath), canonical(entryPath)];
  return [resolve(target), canonical(target)].some((p) => entry.includes(p));
}

/**
 * `sandpipe projects add|remove|list`（#1318）：维护本机项目登记文件。add 把路径 resolve 成绝对路径再取真实路径后登记
 * （#1397：`./a` 与 `/abs/a`、经符号链接的写法、macOS 上 `/var` 与 `/private/var` 都不会登记成两条），要求目录存在
 * 且是 sandpipe 项目、没登记过；remove 按同一口径删（旧文件里没解析过的写法也认，目录已不存在时按 resolve 后的写法比）；
 * list 列出显示名与路径、目录已不存在的标出，空表提示怎么登记。参数校验（未知 flag、位置参数个数）已由 cli-args.ts 在
 * 分派前挡掉（退出码 2），这里兜底直接调用的情况（退出码 1）。
 * `sandpipe projects add|remove|list` (#1318): maintains the local project registry. add resolves the path to an
 * absolute one, takes its real path, and registers that (#1397: `./a` and `/abs/a`, a spelling through a symlink, and
 * macOS's `/var` vs `/private/var` never register as two rows), demanding an existing sandpipe project not yet
 * registered; remove deletes by the same rule (unresolved spellings in old registries match too, and once the
 * directory is gone the comparison falls back to the resolved spelling); list shows display names and paths, flagging
 * directories that no longer exist, and an empty registry says how to register. Argument validation (unknown flags,
 * positional counts) already ran in cli-args.ts before dispatch (exit code 2); the guards here cover direct calls
 * (exit code 1).
 */
export async function projects(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // 摘出 --name（空格与 = 两种写法）与它的值，剩下的都是位置参数（子命令、路径）。值缺失在校验层已拦，这里兜底。
  // Peel off --name (both the space and the = form) with its value; everything left is a positional (subcommand,
  // path). A missing value was already stopped at the validation layer; this covers direct calls.
  const args: string[] = [];
  let name: string | undefined;
  let nameBad = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--name") {
      name = argv[i + 1];
      if (name === undefined || name.startsWith("-")) nameBad = true;
      else i++;
    } else if (a.startsWith("--name=")) {
      name = a.slice("--name=".length);
      if (name === "") nameBad = true;
    } else args.push(a);
  }
  if (nameBad) {
    fail(`--name 需要一个值（用法：${USAGE}）`, `--name needs a value (usage: ${USAGE_EN})`);
    return;
  }
  const [sub, target, ...extra] = args;
  const usage = t(`（用法：${USAGE}）`, ` (usage: ${USAGE_EN})`);
  if (sub === undefined) {
    fail(`缺少子命令${usage}`, `Missing a subcommand${usage}`);
    return;
  }
  if (sub !== "add" && sub !== "remove" && sub !== "list") {
    fail(`不认识的子命令：${sub}${usage}`, `Unknown subcommand: ${sub}${usage}`);
    return;
  }
  const file = projectsFile(env);
  if (sub === "list") {
    if (target !== undefined) {
      fail(`不认识的参数：${target}${usage}`, `Unknown argument: ${target}${usage}`);
      return;
    }
    listProjects(file);
    return;
  }
  if (target === undefined) {
    fail(`缺少路径：${sub}${usage}`, `Missing a path: ${sub}${usage}`);
    return;
  }
  if (extra.length > 0) {
    fail(`不认识的参数：${extra.join(" ")}${usage}`, `Unknown argument: ${extra.join(" ")}${usage}`);
    return;
  }
  // 路径先 resolve 再取真实路径，之后显示与存储都用它（#1397）：登记文件是机器口径，./ 的拼法、经符号链接的路径、macOS 上
  // /var 与 /private/var 两种写法都不该造成重复或漏删；路径不存在时它就是 resolve 的结果。重复检查与删除都走 sameProject。
  // Paths are resolved, then made real, and that is what gets shown and stored (#1397): the registry is the machine's
  // view, so ./ spellings, paths through a symlink, and macOS's /var vs /private/var must not cause duplicates or
  // missed removals; when the path does not exist this is just the resolved path. Both the duplicate check and the
  // removal go through sameProject.
  const dir = canonical(target);
  const read = readProjects(file);
  if (!read.ok) {
    fail(read.error, read.error);
    return;
  }
  if (sub === "add") {
    if (!existsSync(dir)) {
      fail(`路径不存在：${dir}`, `No such path: ${dir}`);
      return;
    }
    if (!isSandpipeProject(dir)) {
      fail(`不是 sandpipe 项目（目录下要有 .sandcastle/${CONFIG_FILE}）：${dir}`, `Not a sandpipe project (the directory needs .sandcastle/${CONFIG_FILE}): ${dir}`);
      return;
    }
    if (read.list.some((e) => sameProject(e.path, target))) {
      fail(`已经登记过：${dir}（要先 sandpipe projects remove 才能重新 add）`, `Already registered: ${dir} (run sandpipe projects remove before adding it again)`);
      return;
    }
    writeJsonAtomic(file, name === undefined ? [...read.list, { path: dir }] : [...read.list, { path: dir, name }]);
    console.log(t(`已登记 ${name ?? basename(dir)}：${dir}`, `Registered ${name ?? basename(dir)}: ${dir}`));
    return;
  }
  const kept = read.list.filter((e) => !sameProject(e.path, target));
  if (kept.length === read.list.length) {
    fail(`没有登记这个路径：${dir}`, `This path is not registered: ${dir}`);
    return;
  }
  writeJsonAtomic(file, kept);
  console.log(t(`已移除 ${dir}`, `Removed ${dir}`));
}

/** 列出登记表：显示名（缺省用路径末段）、路径、目录已不存在的标出；空表提示怎么登记。 / List the registry: display name (defaulting to the path's last segment), path, missing directories flagged; an empty registry says how to register. */
function listProjects(file: string): void {
  const read = readProjects(file);
  if (!read.ok) {
    fail(read.error, read.error);
    return;
  }
  if (read.list.length === 0) {
    console.log(t("还没有登记任何项目。用 sandpipe projects add <路径> 登记一个。", "No projects registered yet. Register one with sandpipe projects add <path>."));
    return;
  }
  console.log(t(`已登记 ${read.list.length} 个项目（显示名 / 路径）：`, `${read.list.length} project(s) registered (display name / path):`));
  for (const e of read.list) {
    const missing = existsSync(e.path) ? "" : t("（目录不存在）", " (missing)");
    console.log(`  ${e.name ?? basename(e.path)}  ${e.path}${missing}`);
  }
}
