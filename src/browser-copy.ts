// 从沙箱收回 .browser-check/ 的拷贝与读取（#753）：PR 验收时安装钩子和 dev server 跑的是 PR 的代码，bind-mount 下
// .browser-check/ 就在宿主机 worktree 里，PR 能往里写符号链接。跟随链接就会把宿主机文件（仓库的 .env、家目录下的
// token 配置）拷进产物目录、读进报告或镜像上传，所以这里一律不跟随。不用「先 lstat 判类型、再另行拷贝」：收产物时
// 沙箱还开着，PR 留下的后台进程能在判断和拷贝之间把文件换成链接（cpSync 的 filter 与随后跟随链接的 copyFileSync
// 就是这样两步）。这里每个文件只 open 一次（O_NOFOLLOW：最后一段是链接就打开失败；O_NONBLOCK：命名管道不会卡住
// 宿主机），对同一个 fd 用 fstat 确认是普通文件，再从这个 fd 读内容写到目标，判断和读取落在同一个文件上。
// 只拷 .browser-check/ 顶层的 RESULT.md 和截图（*.png / *.jpg / *.jpeg）：使用方只读这些，子目录不递归、不拷，
// 名字对不上的条目也不拷。被跳过的条目等同于没交，由 withBrowser 判成留给人（fail-closed）。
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
// Skipped entries count as not handed over, which withBrowser leaves for a human (fail-closed).

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 截图文件名。 / Screenshot file names. */
export const SHOT_NAME = /\.(png|jpe?g)$/i;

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
 * 真目录时什么都不做、返回 false。
 * Copy the top-level RESULT.md and screenshots of from to to (clearing to first), copying only regular files and
 * skipping links, subdirectories and every other type; when from itself isn't a real directory, do nothing and return false.
 */
export function copyBrowserDir(from: string, to: string): boolean {
  if (!isRealDir(from)) return false;
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  let names: string[];
  try {
    names = readdirSync(from);
  } catch {
    return true;
  }
  for (const name of names.filter(wanted)) {
    const content = readNoFollow(join(from, name));
    if (content) writeFileSync(join(to, name), content);
  }
  return true;
}

/** 路径本身是普通文件时读出内容（一次不跟随链接的 open 加 fstat），链接、目录、不存在都返回 undefined。 / Read the content when the path itself is a regular file (one no-follow open plus fstat); a link, directory or missing path gives undefined. */
export function readRegularFile(path: string): string | undefined {
  return readNoFollow(path)?.toString("utf8");
}
