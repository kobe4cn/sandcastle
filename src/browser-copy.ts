// 从沙箱收回 .browser-check/ 的拷贝与读取（#753）：PR 验收时安装钩子和 dev server 跑的是 PR 的代码，bind-mount 下
// .browser-check/ 就在宿主机 worktree 里，PR 能往里写符号链接。跟随链接就会把宿主机文件（仓库的 .env、家目录下的
// token 配置）拷进产物目录、读进报告或镜像上传，所以这里一律不跟随：.browser-check 本身必须是真目录，拷贝只放行
// 普通文件和目录，读文件前先确认是普通文件。被跳过的条目等同于没交，由 withBrowser 判成留给人（fail-closed）。
// Copying and reading .browser-check/ back from the sandbox (#753): during PR acceptance the install hooks and the dev
// server run the PR's code, and under bind-mount .browser-check/ sits in the host worktree, so the PR can plant
// symlinks there. Following them would copy host files (the repo's .env, a token config under the home directory)
// into the artifact directory, the report or the mirror upload, so nothing here follows a link: .browser-check itself
// must be a real directory, the copy lets only regular files and directories through, and a file is confirmed regular
// before it's read. Skipped entries count as not handed over, which withBrowser leaves for a human (fail-closed).

import { cpSync, lstatSync, readFileSync, rmSync } from "node:fs";

/** 路径本身（不跟随链接）是不是真目录；不存在算不是。 / Whether the path itself (no link following) is a real directory; missing counts as no. */
const isRealDir = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * 把 from 拷到 to（先清空 to），只拷普通文件和目录，符号链接和其他类型一律跳过；from 本身不是真目录时什么都不做、返回 false。
 * Copy from to to (clearing to first), copying only regular files and directories and skipping symlinks and every other
 * type; when from itself isn't a real directory, do nothing and return false.
 */
export function copyBrowserDir(from: string, to: string): boolean {
  if (!isRealDir(from)) return false;
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      try {
        const s = lstatSync(src);
        return s.isFile() || s.isDirectory();
      } catch {
        return false;
      }
    },
  });
  return true;
}

/** 路径本身是普通文件时读出内容，链接、目录、不存在都返回 undefined。 / Read the content when the path itself is a regular file; a link, directory or missing path gives undefined. */
export function readRegularFile(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return readFileSync(path, "utf8");
}
