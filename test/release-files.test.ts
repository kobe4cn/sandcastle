// 发布物完整性：README 和用户手册里相对链接指向的文件，必须同时随 npm 包（package.json 的 files）和 releases 仓库（release.yml 的同步步骤）发布，防止手册再链到没发布的文件（#577）。
// Published-artifact completeness: every file a relative link in README or the user manuals points at must ship both in the npm package (package.json files) and the releases repository (the sync step of release.yml), so manuals stop linking to unpublished files (#577).
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// 扫描随包发布、又互相链接的入口文件：README 在仓库根、docs/ 在 docs/ 目录，链接按各自所在目录解析。
// The entry files that ship and cross-link: README resolves from the repo root, docs/ from docs/.
const SCANNED = [
  "README.md",
  "README.zh-CN.md",
  "CHANGELOG.md",
  "docs/config.md",
  "docs/config.zh-CN.md",
  "docs/onboarding-checklist.md",
  "docs/onboarding-checklist.zh-CN.md",
  "docs/security.md",
  "docs/security.zh-CN.md",
  "docs/ecs-sandbox.md",
  "docs/ecs-sandbox.zh-CN.md",
  "docs/team-guide.md",
  "docs/team-guide.zh-CN.md",
];
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const workflowSteps = (workflowYaml: string): { name?: string; run?: string }[] =>
  (parse(workflowYaml) as { jobs: { release: { steps: { name?: string; run?: string }[] } } }).jobs.release.steps;

/** markdown 里的相对链接目标，解析成仓库根路径：先剥掉 fenced 代码块与行内反引号（CHANGELOG 里有字面的 `![名字](路径)`），跳过 http(s) / mailto / 纯锚点，去掉 #锚点（含中文锚点）与 ./ 前缀，再按 from 所在目录 join。
 * Relative link targets in markdown, resolved to repo-root paths: strips fenced code blocks and inline backticks first (CHANGELOG has a literal `![名字](路径)`), skips http(s) / mailto / pure anchors, drops #anchors (Chinese ones included) and ./ prefixes, then joins against the directory of from. */
const relativeLinks = (md: string, from: string): string[] =>
  (md.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "").match(/\]\(([^)\s]+)\)/g) ?? [])
    .map((m) => m.slice(2, -1))
    .filter((t) => !/^(https?:|mailto:|#)/.test(t))
    .map((t) => t.replace(/#.*$/, "").replace(/^\.\//, ""))
    .filter((t) => t !== "")
    .map((t) => posix.join(posix.dirname(from), t));

/** release.yml 发布到 releases 仓库的文件：文档同步 step 里每行 `cp <src…> releases-repo/<dir>/` 映射成 <dir>/<basename>，加上 `gh release create` 的字面路径资产（引号里的 $ 展开、-- 旗标起之后的选项都不算）。
 * Files release.yml publishes to the releases repository: each `cp <src…> releases-repo/<dir>/` line of the doc-sync step maps to <dir>/<basename>, plus the literal-path assets of `gh release create` (quoted $ expansions, and options from a -- flag on, don't count). */
const releaseSyncList = (workflowYaml: string): string[] => {
  const list: string[] = [];
  for (const step of workflowSteps(workflowYaml)) {
    if (!step.name || !step.run) continue;
    for (const line of step.run.replace(/\\\n/g, " ").split("\n")) {
      const cp = line.match(/^cp\s+(.+?)\s+releases-repo\/(\S*)\s*$/);
      if (cp && step.name.startsWith("把 README 和文档同步")) {
        for (const src of cp[1].trim().split(/\s+/)) list.push(posix.join(cp[2].replace(/\/+$/, ""), posix.basename(src)));
      }
      if (step.name.startsWith("发到 releases 仓库") && line.startsWith("gh release create")) {
        for (const arg of line.replace(/"[^"]*"/g, " ").split(/\s+/).slice(3)) {
          if (arg.startsWith("-")) break;
          // 字面资产路径：字母数字开头、至少一层目录，排除 ./package.json 这类从引号里漏出来的碎片
          // A literal asset path: starts alphanumeric and has at least one directory, excluding fragments like ./package.json leaking out of quotes
          if (/^[A-Za-z0-9_-][\w.-]*(\/[\w.-]+)+$/.test(arg)) list.push(arg);
        }
      }
    }
  }
  return list;
};

/** 链接目标里没被发布清单覆盖的：清单条目按整文件或目录前缀（files 里的 dist、prompts…）匹配。
 * Link targets the publish list misses: an entry covers a link as an exact file or as a directory prefix (dist, prompts… in files). */
const unpublished = (links: string[], list: string[]): string[] =>
  links.filter((l) => !list.some((e) => l === e || l.startsWith(`${e}/`)));

const files: string[] = JSON.parse(read("package.json")).files;
const syncList = releaseSyncList(read(".github/workflows/release.yml"));

describe("发布清单覆盖手册的相对链接 / the publish list covers manual links", () => {
  for (const name of SCANNED) {
    it(`${name} 的相对链接都随 npm 包和 releases 仓库发布 / relative links all ship`, () => {
      const links = relativeLinks(read(name), name);
      // 两份清单分别断言：只在其中一边（如只进 files 没进 releases 仓库）也算漏发
      // Asserted against each list separately: shipping on only one side (e.g. files but not the releases repo) still counts as missing
      expect(unpublished(links, files)).toEqual([]);
      expect(unpublished(links, syncList)).toEqual([]);
    });
  }

  it("security / ecs-sandbox 中英四份与 ECS 模板都在 files 和同步列表里，模板并作为 release 资产上传 / the security and ecs-sandbox manuals and the ECS template enter files and the sync list, the template also uploaded as a release asset", () => {
    for (const p of [
      "docs/security.md",
      "docs/security.zh-CN.md",
      "docs/ecs-sandbox.md",
      "docs/ecs-sandbox.zh-CN.md",
      "deploy/aws/ecs-sandbox.yaml",
    ]) {
      expect(files).toContain(p);
      expect(syncList).toContain(p);
    }
    const create = workflowSteps(read(".github/workflows/release.yml")).find((s) => s.name?.startsWith("发到 releases 仓库"))!.run!;
    expect(create).toMatch(/gh release create[^\n]*deploy\/aws\/ecs-sandbox\.yaml/);
  });

  it("team-guide 中英两份都在 files 和同步列表里 / both team-guide copies are in files and the sync list", () => {
    for (const p of ["docs/team-guide.md", "docs/team-guide.zh-CN.md"]) {
      expect(files).toContain(p);
      expect(syncList).toContain(p);
    }
  });

  it("反例：指向未发布文件的链接会被报出 / counterexample: a link to an unpublished file is reported", () => {
    const links = relativeLinks("[x](internal/plan.md)", "docs/config.md");
    expect(unpublished(links, files)).toEqual(["docs/internal/plan.md"]);
    expect(unpublished(links, syncList)).toEqual(["docs/internal/plan.md"]);
  });

  it("反例：只在 files 里、没进同步列表的链接目标也会被报出 / counterexample: a link target in files but not in the sync list is reported", () => {
    const links = relativeLinks("[x](prompts/foo.md)", "README.md");
    expect(unpublished(links, files)).toEqual([]);
    expect(unpublished(links, syncList)).toEqual(["prompts/foo.md"]);
  });

  it("反例：行内反引号里的链接语法不算链接 / counterexample: link syntax inside inline backticks is not a link", () => {
    const links = relativeLinks("用 `sandpipe` 跑；`[a](b.md)` 只是示例 / run `sandpipe`; `[a](b.md)` is an example", "docs/config.md");
    expect(unpublished(links, files)).toEqual([]);
    expect(unpublished(links, syncList)).toEqual([]);
  });
});
