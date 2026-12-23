// 从沙箱收回 .browser-check/ 的拷贝与读取（#753）：PR 验收时安装钩子和 dev server 跑的是 PR 的代码，bind-mount 下
// .browser-check/ 就在宿主机 worktree 里，PR 能往里写符号链接。跟随链接就会把宿主机文件（仓库的 .env、家目录下的
// token 配置）拷进产物目录、读进报告或镜像上传，所以这里一律不跟随。不用「先 lstat 判类型、再另行拷贝」：收产物时
// 沙箱还开着，PR 留下的后台进程能在判断和拷贝之间把文件换成链接（cpSync 的 filter 与随后跟随链接的 copyFileSync
// 就是这样两步）。这里每个文件只 open 一次（O_NOFOLLOW：最后一段是链接就打开失败；O_NONBLOCK：命名管道不会卡住
// 宿主机），对同一个 fd 用 fstat 确认是普通文件，再从这个 fd 读内容写到目标，判断和读取落在同一个文件上。
// 只拷 .browser-check/ 顶层的 RESULT.md 和截图（*.png / *.jpg / *.jpeg）：使用方只读这些，子目录不递归、不拷，
// 名字对不上的条目也不拷。被跳过的条目等同于没交，由 withBrowser 判成留给人（fail-closed）。截图文件名先规范化
// （#953）：`@ ( ) [ ]`、反引号和空白换成 `_`，同批重名的在扩展名前加 `-2`、`-3` 递增——发评论时正文路径和附件
// 路径用的都是规范化后的名字（改写匹配得上，也没有可通知的 @mention、截断语法的括号），原名由 originalShotName
// 查出来只进 alt。
// Copying and reading .browser-check/ back from the sandbox (#753): during PR acceptance the install hooks and the dev
// server run the PR's code, and under bind-mount .browser-check/ sits in the host worktree, so the PR can plant
// symlinks there. Following them would copy host files (the repo's .env, a token config under the home directory)
// into the artifact directory, the report or the mirror upload, so nothing here follows a link. It doesn't "lstat the
// type, then copy separately": the sandbox is still running during collection, and a background process left by the
// PR can swap a file for a link between the check and the copy (cpSync's filter followed by its link-following
// copyFileSync is exactly those two steps). Each file is opened once here (O_NOFOLLOW: opening fails when the last
// component is a link; O_NONBLOCK: a named pipe can't hang the host), fstat on that same fd confirms it's a regular
// file, and the content is read from that fd and written to the target, so the check and the read hit the same file.
// Only the top-level RESULT.md and screenshots (*.png / *.jpg / *.jpeg) of .browser-check/ are copied: the consumers
// read nothing else, subdirectories aren't recursed into or copied, and entries with other names aren't copied either.
// Skipped entries count as not handed over, which withBrowser leaves for a human (fail-closed). Screenshot file names
// are normalized first (#953): `@ ( ) [ ]`, the backtick and whitespace become `_`, and same-batch collisions get
// `-2`, `-3` before the extension — comments reference shots by the normalized name for both the body path and the
// attachment path (the rewrite matches, and there's no pinging mention or bracket to cut the syntax short), with the
// original name only reachable via originalShotName for the alt text.

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";

/** 截图文件名。 / Screenshot file names. */
export const SHOT_NAME = /\.(png|jpe?g)$/i;

/**
 * 截图文件名的安全形式（#953，纯函数）：`@ ( ) [ ]`、反引号和空白（含 TAB / 换行）换成 `_`，其余字符照原样保留
 * ——清单只按人给的这几个，不自行扩大（`\`、`#` 等不在范围内）。扩展名随整体一起保留大小写，`.PNG` 不改。
 * The safe form of a screenshot file name (#953, pure): `@ ( ) [ ]`, the backtick and whitespace (TAB / newline
 * included) become `_`, every other character stays as-is — the list is exactly the one given by the human, never
 * widened (`\`, `#` etc. are out of scope). The extension keeps its case along with the rest; `.PNG` is untouched.
 */
export function normalizeShotName(name: string): string {
  return name.replace(/[@()[\]`\s]/g, "_");
}

// 真被改过名的截图：规范化后的绝对路径（resolve 统一形式）→ 原名。只进 alt 显示，不参与判定；
// 每次拷贝先清掉同目标目录的旧条目，目录已重建、旧映射是过期数据。
// Screenshots actually renamed: normalized absolute path (resolved, the canonical form) → original name. Alt text
// only, never a decision input; each copy first drops stale entries for the same target directory — the directory
// was rebuilt, so old mappings are expired data.
const renamedShots = new Map<string, string>();

/**
 * 截图在产物目录里的原名（#953）：只有真被 normalizeShotName 改过名的才记，没改过名（或路径不认识）返回
 * undefined。key 和查询都走 resolve，和调用方拼路径的形式无关。
 * The original name of a screenshot in the artifact directory (#953): recorded only for names actually changed by
 * normalizeShotName, undefined for unchanged (or unknown) paths. Both the key and the lookup go through resolve, so
 * the caller's way of joining the path doesn't matter.
 */
export function originalShotName(path: string): string | undefined {
  return renamedShots.get(resolve(path));
}

/** 要拷的顶层条目名：RESULT.md 或截图。 / Top-level entry names to copy: RESULT.md or a screenshot. */
const wanted = (name: string): boolean => name === "RESULT.md" || SHOT_NAME.test(name);

/** 路径本身（不跟随链接）是不是真目录；不存在算不是。 / Whether the path itself (no link following) is a real directory; missing counts as no. */
const isRealDir = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * 不跟随链接地打开一次，fd 上确认是普通文件后从同一个 fd 读出字节；打不开（ELOOP 等）或不是普通文件返回 undefined。
 * Open once without following links and, after confirming on the fd that it's a regular file, read the bytes from that
 * same fd; undefined when it can't be opened (ELOOP etc.) or isn't a regular file.
 */
function readNoFollow(path: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * 把 from 顶层的 RESULT.md 和截图拷到 to（先清空 to），只拷普通文件，链接、子目录和其他类型一律跳过；from 本身不是
 * 真目录时什么都不做、返回 false。截图落盘前用 normalizeShotName 改成安全文件名：先把不用改的原名占住（本来合法
 * 的文件不会被挤成 `-2`），再按排序给要改的分配，循环加 `-2`、`-3`……直到没人占用（`a_b-2.png` 本身也可能已存在），
 * 判重转小写比较，免得在大小写不敏感的文件系统上互相覆盖。改名记录进 renamedShots 供 originalShotName 查。
 * Copy the top-level RESULT.md and screenshots of from to to (clearing to first), copying only regular files and
 * skipping links, subdirectories and every other type; when from itself isn't a real directory, do nothing and return false.
 * Screenshots get a safe name from normalizeShotName before landing: unchanged originals claim their names first (a
 * file whose original name is already safe never gets pushed to `-2`), then the renames are assigned in sorted order,
 * looping `-2`, `-3`, … until unclaimed (`a_b-2.png` itself may already exist), comparing lowercased so case-insensitive
 * filesystems never overwrite one another. Renames go into renamedShots for originalShotName to find.
 */
export function copyBrowserDir(from: string, to: string): boolean {
  if (!isRealDir(from)) return false;
  // 目录随后整个重建，旧的同目录改名记录一并清掉。 / The directory is rebuilt wholesale, so old rename records for
  // it are dropped along with it.
  const prefix = resolve(to) + sep;
  for (const key of [...renamedShots.keys()]) {
    if (key.startsWith(prefix)) renamedShots.delete(key);
  }
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  let names: string[];
  try {
    names = readdirSync(from);
  } catch {
    return true;
  }
  // RESULT.md 是使用方按固定名读的，永不改名；只有截图走 normalizeShotName。 / RESULT.md is read by a fixed name and
  // never renamed; only screenshots go through normalizeShotName.
  const shots = names.filter((name) => SHOT_NAME.test(name)).sort();
  const taken = new Set(shots.filter((name) => normalizeShotName(name) === name).map((name) => name.toLowerCase()));
  const targetOf = new Map<string, string>();
  for (const name of shots) {
    const safe = normalizeShotName(name);
    if (safe === name) continue;
    const ext = extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    let candidate = safe;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}${ext}`;
    taken.add(candidate.toLowerCase());
    targetOf.set(name, candidate);
  }
  for (const name of names.filter(wanted)) {
    const content = readNoFollow(join(from, name));
    if (!content) continue;
    const target = targetOf.get(name);
    writeFileSync(join(to, target ?? name), content);
    // 写成功才记改名：链接等读不到的条目等同没交，不留在映射里。 / Record the rename only after a successful write:
    // entries that couldn't be read (links etc.) count as not handed over and stay out of the map.
    if (target) renamedShots.set(resolve(join(to, target)), name);
  }
  return true;
}

/** 路径本身是普通文件时读出内容（一次不跟随链接的 open 加 fstat），链接、目录、不存在都返回 undefined。 / Read the content when the path itself is a regular file (one no-follow open plus fstat); a link, directory or missing path gives undefined. */
export function readRegularFile(path: string): string | undefined {
  return readNoFollow(path)?.toString("utf8");
}
