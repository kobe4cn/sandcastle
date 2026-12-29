// #1244 的集成测试夹具：临时 git 仓库（bare origin）+ 内存假 forge + 宿主机 worktree 假沙箱 + 假 prep 会话。
// 全部输入都是假值：令牌是 fake-*-not-real、域名是 .invalid、邮箱是 fixture@example.invalid——没有任何真实凭据。
// Integration-test fixtures for #1244: a temp git repo (bare origin) + an in-memory fake forge + a host-worktree fake
// sandbox + a fake prep session. Every input is fake: tokens are fake-*-not-real, domains are .invalid, the email is
// fixture@example.invalid — no real credentials anywhere.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { DEFAULT_LABELS, resolveProject, type Project } from "../src/profile.ts";
import type { Forge, ForgeComment, ForgeIssue, ForgePr, ForgeReviewComment, IssueState, MergeMethod, PrCheck } from "../src/forge.ts";
import type { Author } from "../src/trust.ts";
import { shellQuote } from "../src/shell.ts";
import { setMainDeps } from "../src/main-deps.ts";

/** 假身份：议题作者、评论者、沙箱里的 git 提交人全是它，全部是假值。 / The fake identity: ticket author, commenter and the sandbox git committer are all it, all fake. */
const HOST_LOGIN = "alice-host";
const HOST_AUTHOR: Author = { login: HOST_LOGIN, bot: false };
const FIXTURE_EMAIL = "fixture@example.invalid";
const FIXTURE_NAME = "fixture-author";
/** implement 假会话的完成信号，与 main.ts 的 COMPLETE 一字不差。 / The fake implement session's completion signal, byte-identical to main.ts's COMPLETE. */
const COMPLETE = "<promise>COMPLETE</promise>";

/** 在某目录跑一条 git 命令，返回 stdout；失败直接抛（夹具搭建失败就该响）。env 传了就整份替换（rebase --continue 要 GIT_EDITOR=true 免交互编辑器）。夹具内部和测试断言共用（导出给冲突提交的搭建用）。 / Run one git command in a directory, return stdout; throw on failure (fixture setup should be loud). A given env replaces the whole environment (rebase --continue needs GIT_EDITOR=true to stay non-interactive). Shared by the fixture internals and test assertions (exported for the conflict commit's setup). */
export function git(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: opts.env });
}

/**
 * `sh -c` 真跑一条命令，行就绪就回调 onLine（假沙箱的 exec 必须支持流式，这是提供者契约）。
 * Run one command with `sh -c` for real, calling onLine as lines arrive (the fake sandbox's exec must stream — that's
 * the provider contract).
 */
function runShell(command: string, opts: { cwd?: string; onLine?: (line: string) => void; stdin?: string } = {}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    // 按行切流：攒缓冲、见 \n 就吐一行，结尾不足一行的余量也吐出去。
    // Split a stream into lines: buffer, emit on \n, and flush the trailing partial line at the end.
    const drain = (stream: NodeJS.ReadableStream | null, append: (chunk: string) => void) => {
      if (stream === null) return;
      let pending = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        append(chunk);
        pending += chunk;
        for (;;) {
          const at = pending.indexOf("\n");
          if (at < 0) break;
          const line = pending.slice(0, at);
          pending = pending.slice(at + 1);
          if (line.length > 0) opts.onLine?.(line);
        }
      });
      stream.on("end", () => {
        if (pending.length > 0) opts.onLine?.(pending);
      });
    };
    drain(child.stdout, (chunk) => {
      stdout += chunk;
    });
    drain(child.stderr, (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    // 契约：非零退出码原样带回，不抛。 / Contract: a non-zero exit code comes back as data, never a throw.
    child.on("close", (code) => resolve({ stdout, stderr, exitCode: code ?? 1 }));
    // 子进程（如 `true` 这类门槛命令）不读 stdin 就退出时，往它的 stdin 写会 EPIPE；假会话从 options 拿
    // prompt、不读 stdin，输入丢了无害，吞掉这个错误不让它炸进程。
    // When the child (a `true` gate command, say) exits without reading its stdin, writing to it EPIPEs; the fake
    // sessions take their prompt from options and never read stdin, so a lost write is harmless — swallow the error
    // instead of letting it crash the process.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.stdin ?? "");
  });
}

/** PROJECT.md：只有四个必填节（未知标题、重复节、空必填节都会让解析抛错，所以照规则写）。 / PROJECT.md: only the four required sections (unknown headings, duplicates or an empty required section would make the parser throw, so it's written to the rules). */
const PROJECT_MD = `## 概况

集成测试夹具项目：一个只有假文件的最小仓库，给正常路径用例当靶子，没有真实业务。

## 开发命令

\`\`\`bash
true
\`\`\`

## 测试

\`\`\`bash
true
\`\`\`

## 提交

提交主题写 \`feat: <标题>\`，其余随意。
`;

/** models.json：一个 third-party 档案（env 带 ANTHROPIC_BASE_URL 就算），九个阶段全指到它；凭据走 .env 的假值。 */
/** models.json: one third-party profile (an env with ANTHROPIC_BASE_URL marks it), all nine phases pointing at it; credentials come from the fake .env values. */
const MODELS_JSON = JSON.stringify(
  {
    profiles: {
      fake: {
        harness: "claude-code",
        model: "fake-model",
        env: {
          ANTHROPIC_AUTH_TOKEN: "${FAKE_KEY}",
          ANTHROPIC_BASE_URL: "https://forge-fixture.invalid/api",
        },
        limitPattern: "fake-limit-hit",
      },
    },
    phases: {
      prep: ["fake"],
      implement: ["fake"],
      verify: ["fake"],
      review: ["fake"],
      revise: ["fake"],
      fix: ["fake"],
      rebase: ["fake"],
      "re-review": ["fake"],
      accept: ["fake"],
    },
  },
  null,
  2,
);

/** .env：被 models.json 的 ${…} 引用与 forge.tokenEnv 读的假值。 / .env: fake values referenced by models.json's ${…} and read for forge.tokenEnv. */
const ENV_FILE = `FAKE_KEY=fake-key-not-real\nFAKE_FORGE_TOKEN=fake-token-not-real\n`;

/** implement 假会话写的验收说明：三个小标题齐全、有编号步骤、没有 `## ` 二级标题（checkAcceptanceNotes 的全部规则）。 */
/** The acceptance notes the fake implement session writes: all three headings, a numbered step, no `## ` level-2 heading (every rule of checkAcceptanceNotes). */
const NOTES_MD = `### 做了什么
夹具实现：新增 fake-change.md，一个假功能文件（集成测试）。

### 怎么验证
1. 本地门槛脚本由集成用例注入（默认 \`true\`），不依赖真实工具链（验收标准 1）。

### 最终效果
无用户可见变化：这是集成测试夹具。
`;

export type TempRepo = { root: string; origin: string; work: string };

/**
 * 建一个真 git 的临时仓库：bare 的 origin + 带 .sandcastle/（PROJECT.md、models.json、.env）的 work clone，
 * 初始提交推到 origin/main。清理由调用方对 root 整目录 rm。
 * Build a real-git temp repo: a bare origin plus a work clone carrying .sandcastle/ (PROJECT.md, models.json, .env),
 * with the initial commit pushed to origin/main. Cleanup is the caller's rm of the root directory.
 */
export function createTempRepo(): TempRepo {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-it-repo-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(root, ["init", "--bare", "--initial-branch=main", origin]);
  git(root, ["init", "--initial-branch=main", work]);
  git(work, ["config", "user.email", FIXTURE_EMAIL]);
  git(work, ["config", "user.name", FIXTURE_NAME]);
  writeFileSync(join(work, "README.md"), "# 夹具仓库（集成测试）\n\n全部内容都是假数据。\n");
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "fake-app.ts"), "export const fakeApp = (): string => \"fixture\";\n");
  const conf = join(work, ".sandcastle");
  mkdirSync(conf, { recursive: true });
  writeFileSync(join(conf, "PROJECT.md"), PROJECT_MD);
  writeFileSync(join(conf, "models.json"), MODELS_JSON);
  writeFileSync(join(conf, ".env"), ENV_FILE);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-m", "chore: 夹具初始提交（全部假数据）"]);
  git(work, ["remote", "add", "origin", origin]);
  git(work, ["push", "-u", "origin", "main"]);
  return { root, origin, work };
}

/** 内存里的一个议题。 / One ticket in memory. */
type MemIssue = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  updatedAt: string;
  author: Author;
  closed: boolean;
  comments: ForgeComment[];
};

/** 内存里的一个 PR。 / One PR in memory. */
type MemPr = {
  id: string;
  branch: string;
  base: string;
  body: string;
  open: boolean;
  merged: boolean;
  comments: (ForgeComment & { at: string })[];
};

/** 假 forge 对测试额外露出的状态与读数。 / The state and readers the fake forge exposes to tests on top of Forge. */
export type MemoryForge = Forge & {
  readonly issues: Map<string, MemIssue>;
  readonly pulls: Map<string, MemPr>;
  readonly repoLabels: Set<string>;
  /** mergePr 收到的调用，测试断言用。 / The calls mergePr received, for test assertions. */
  readonly merges: { id: string; method: MergeMethod }[];
  /** 诊断串：forge 收到的调用按序拼接，红-绿调试时看流水线走到了哪。 / Diagnostics: the calls the forge received, joined in order, showing how far the pipeline got during a red run. */
  log(): string;
  /** 测试用：读一个议题的原始记录。 / For tests: read one ticket's raw record. */
  issueRecord(id: string): MemIssue | undefined;
};

/**
 * bare 仓库里 `merge-base --is-ancestor`：退出码 0 是祖先、1 是不是，其他退出码是命令真失败了
 * （夹具坏了就该响，不能把坏夹具当成「不能合并」）。
 * `merge-base --is-ancestor` in a bare repo: exit 0 means ancestor, 1 means not, any other code is a real failure
 * (a broken fixture should be loud, not masquerade as "unmergeable").
 */
function isAncestor(cwd: string, from: string, to: string): boolean {
  try {
    git(cwd, ["merge-base", "--is-ancestor", from, to]);
    return true;
  } catch (e) {
    if ((e as { status?: number }).status === 1) return false;
    throw e;
  }
}

/**
 * 内存假 forge：实现 src/forge.ts 的全部必选接口，记录 mergePr / 评论 / 标签调用；prChecks 恒通过、
 * repoPermission 恒 write、prMergeable 恒 clean；mergePr 会按平台习惯按正文里的 `Closes #N` 关议题。
 * 返回对象字面量（方法和 githubForge 一样是自有属性）：main.ts 会用 redactingForge / invalidatingForge
 * 包它，两者都靠 `{...forge}` 展开——类实例的方法在原型上，展开后会整个丢掉。
 * 给了 opts.origin 时 mergePr 真按真平台合并：分支已包含 main 才成功（把 bare main 快进到分支顶端，
 * main 上有冲突提交时按不能快进抛错，触发流水线的 rebase 补救）；没给就只落记录。
 * The in-memory fake forge: implements every required member of src/forge.ts and records mergePr / comment / label
 * calls; prChecks always pass, repoPermission is always write, prMergeable always clean; mergePr closes the issues
 * named by the body's `Closes #N`, as the real hosts do. It returns an object literal (methods are own properties,
 * like githubForge): main.ts wraps it with redactingForge / invalidatingForge, both of which spread `{...forge}` —
 * a class instance's methods live on the prototype and would be dropped wholesale by the spread.
 * With opts.origin set, mergePr merges like the real hosts: it only succeeds when the branch already contains main
 * (the bare main is fast-forwarded to the branch tip; with a conflicting commit on main it throws as unmergeable,
 * triggering the pipeline's rebase rescue), and without one it only records the merge.
 */
export function createMemoryForge(
  seed: { number: number; title: string; body: string },
  // origin 给了就按真平台合并（见 mergePr）；onCreatePr 在 PR 记录完调用，用例在回调里往 bare origin 的 main 推冲突提交。
  // With an origin the merge follows the real hosts (see mergePr); onCreatePr fires once the PR is recorded, and the
  // case pushes the conflicting commit to the bare origin's main from that callback.
  opts: { origin?: string; onCreatePr?: () => void } = {},
): MemoryForge {
  const issues = new Map<string, MemIssue>();
  const pulls = new Map<string, MemPr>();
  const repoLabels = new Set<string>();
  const merges: { id: string; method: MergeMethod }[] = [];
  const trace: string[] = [];
  let nextPrId = 1;

  issues.set(String(seed.number), {
    number: seed.number,
    title: seed.title,
    body: seed.body,
    // 种子就带 picked 标签：流水线只捡带 Sandcastle 的议题，等于人已经选中了它。
    // The seed carries the picked label: the pipeline only picks tickets labelled Sandcastle — as if a human had picked it.
    labels: ["Sandcastle"],
    updatedAt: new Date().toISOString(),
    author: HOST_AUTHOR,
    closed: false,
    comments: [],
  });

  const note = (call: string): void => {
    trace.push(call);
  };
  const touch = (id: string): void => {
    const found = issues.get(id);
    if (found !== undefined) found.updatedAt = new Date().toISOString();
  };
  const mustIssue = (id: string): MemIssue => {
    const found = issues.get(id);
    if (found === undefined) throw new Error(`fake-forge：议题 #${id} 不存在 / fake-forge: issue #${id} does not exist`);
    return found;
  };
  const mustPull = (id: string): MemPr => {
    const found = pulls.get(id);
    if (found === undefined) throw new Error(`fake-forge：PR #${id} 不存在 / fake-forge: PR #${id} does not exist`);
    return found;
  };

  return {
    name: "fake-forge",
    tokenEnv: "FAKE_FORGE_TOKEN",
    issues,
    pulls,
    repoLabels,
    merges,
    log: () => trace.join(" | "),
    issueRecord: (id) => issues.get(id),

    checkAccess: () => {
      note("checkAccess");
      return `${HOST_LOGIN} 对 fake/repo 有写权限 / ${HOST_LOGIN} has write access to fake/repo`;
    },
    viewerLogin: () => HOST_LOGIN,
    checkAgentToken: (token: string) => {
      note(`checkAgentToken(${token.slice(0, 5)}…)`);
      return "夹具令牌可用 / the fixture token works";
    },
    listLabels: () => [...repoLabels],
    // 多个 include 标签是 AND（与真 forge 一致：REST issues 列表 `?labels=a,b` 逗号连接即 AND，
    // src/forges/github.ts 的 listOpenIssues）；exclude 是 main.ts 本地过滤，不经过这里。
    // Several include labels are AND (matching the real forge: the REST issues list joins `?labels=a,b` with a
    // literal comma, which is AND — listOpenIssues in src/forges/github.ts); exclude is filtered locally in main.ts and never reaches here.
    listOpenIssues: (labels: string[]) => {
      note(`listOpenIssues(${labels.join(",")})`);
      return [...issues.values()]
        .filter((issue) => !issue.closed && labels.every((label) => issue.labels.includes(label)))
        .map((issue) => ({ number: issue.number, title: issue.title, body: issue.body, labels: [...issue.labels], updatedAt: issue.updatedAt, author: issue.author }));
    },
    repoPermission: (login: string) => (login.toLowerCase() === HOST_LOGIN.toLowerCase() ? "write" : "read"),
    listClosedIssueNumbers: (label: string) => {
      note(`listClosedIssueNumbers(${label})`);
      return [...issues.values()].filter((issue) => issue.closed && issue.labels.includes(label)).map((issue) => issue.number);
    },
    listSplitParents: (withoutLabel: string) =>
      [...issues.values()]
        .filter((issue) => !issue.closed && !issue.labels.includes(withoutLabel) && issue.body.includes("## Split into"))
        .map((issue) => ({ number: issue.number, body: issue.body })),
    issueState: (id: string) => {
      const found = issues.get(id);
      if (found === undefined) return "missing";
      return found.closed ? "closed" : "open";
    },
    issueUpdatedAt: (id: string) => mustIssue(id).updatedAt,
    issue: (id: string) => {
      const found = mustIssue(id);
      return { title: found.title, body: found.body };
    },
    issueComments: (id: string) => [...mustIssue(id).comments],
    createIssue: (issue: { title: string; body: string; labels: string[] }) => {
      note(`createIssue(${issue.title})`);
      const number = Math.max(0, ...[...issues.values()].map((found) => found.number)) + 1;
      issues.set(String(number), {
        number,
        title: issue.title,
        body: issue.body,
        labels: [...issue.labels],
        updatedAt: new Date().toISOString(),
        author: HOST_AUTHOR,
        closed: false,
        comments: [],
      });
      for (const label of issue.labels) repoLabels.add(label);
      return String(number);
    },
    editIssueBody: (id: string, body: string) => {
      note(`editIssueBody(${id})`);
      mustIssue(id).body = body;
      touch(id);
    },
    commentIssue: (id: string, body: string) => {
      note(`commentIssue(${id}, ${body.slice(0, 24)}…)`);
      mustIssue(id).comments.push({ body, author: HOST_AUTHOR });
      touch(id);
    },
    closeIssue: (id: string, comment: string) => {
      note(`closeIssue(${id})`);
      const found = mustIssue(id);
      if (comment.length > 0) found.comments.push({ body: comment, author: HOST_AUTHOR });
      found.closed = true;
      touch(id);
    },
    addLabel: (id: string, label: string) => {
      note(`addLabel(${id}, ${label})`);
      const found = mustIssue(id);
      if (!found.labels.includes(label)) found.labels.push(label);
      repoLabels.add(label);
      touch(id);
    },
    removeLabel: (id: string, label: string) => {
      note(`removeLabel(${id}, ${label})`);
      const found = mustIssue(id);
      found.labels = found.labels.filter((name) => name !== label);
      touch(id);
    },
    ensureLabel: (name: string, _color: string, _description: string): void => {
      // 契约：已存在时抛错，调用方忽略。 / Contract: throws when it exists; callers ignore that.
      if (repoLabels.has(name)) throw new Error(`标签 ${name} 已存在 / label ${name} already exists`);
      repoLabels.add(name);
    },
    closingRef: (issueId: string) => `Closes #${issueId}`,
    linkedPrIds: (issueId: string) => {
      const re = new RegExp(`closes #${issueId}(\\D|$)`, "i");
      return [...pulls.values()].filter((pr) => re.test(pr.body)).map((pr) => pr.id);
    },
    viewPr: (ref: string): ForgePr | null => {
      const found = pulls.get(ref) ?? [...pulls.values()].find((pr) => pr.branch === ref);
      if (found === undefined) return null;
      return {
        id: found.id,
        open: found.open,
        branch: found.branch,
        base: found.base,
        fromFork: false,
        reviews: [],
        comments: found.comments.map((comment) => ({ ...comment })),
        lastCommitAt: new Date().toISOString(),
      };
    },
    prReviewComments: (ref: string): ForgeReviewComment[] => {
      if (!pulls.has(ref)) throw new Error(`fake-forge：PR #${ref} 不存在 / fake-forge: PR #${ref} does not exist`);
      return [];
    },
    findPr: (branch: string, state: "open" | "merged") => [...pulls.values()].find((pr) => pr.branch === branch && (state === "open" ? pr.open : pr.merged))?.id,
    createPr: (pr: { base: string; head: string; title: string; body: string; attachments: string[] }) => {
      note(`createPr(${pr.head} -> ${pr.base})`);
      const id = String(nextPrId++);
      pulls.set(id, { id, branch: pr.head, base: pr.base, body: pr.body, open: true, merged: false, comments: [] });
      opts.onCreatePr?.();
      return id;
    },
    prBody: (id: string) => mustPull(id).body,
    editPrBody: (id: string, body: string) => {
      note(`editPrBody(${id})`);
      mustPull(id).body = body;
    },
    commentPr: (id: string, body: string) => {
      note(`commentPr(${id}, ${body.slice(0, 24)}…)`);
      mustPull(id).comments.push({ body, author: HOST_AUTHOR, at: new Date().toISOString() });
    },
    mergePr: (id: string, method: MergeMethod) => {
      note(`mergePr(${id}, ${method})`);
      const pr = mustPull(id);
      // 学真平台：给 origin 时分支没包含 main 就抛「不能快进」——文案要避开分支保护 / 外部额度的特征，
      // 否则 merge-flow 会改走留 PR / 等额度、不走 rebase。记录与关议题都放在 git 判断之后：失败的合并不进
      // merges、main 也不动。合并成功把 bare main 快进到分支顶端，和真平台把提交搬进 main 一样。
      // Like the real hosts: with an origin, a branch that doesn't contain main throws as "cannot fast-forward" —
      // the wording must dodge the branch-protection / external-quota signatures, or merge-flow would leave the PR /
      // wait for quota instead of rebasing. The record and the issue close both sit after the git check: a failed
      // merge never lands in merges and main stays put. A successful merge fast-forwards the bare main to the branch
      // tip, exactly as a real host moves the commits into main.
      if (opts.origin !== undefined) {
        if (!isAncestor(opts.origin, "main", pr.branch)) {
          throw new Error("fake-forge：不能快进到 main（夹具）/ fake-forge: cannot fast-forward to main (fixture)");
        }
        git(opts.origin, ["update-ref", "refs/heads/main", pr.branch]);
      }
      pr.open = false;
      pr.merged = true;
      merges.push({ id, method });
      // 学真平台：正文里 `Closes #N` 的议题在合并时被自动关掉。
      // Like the real hosts: issues named by the body's `Closes #N` are closed by the merge itself.
      for (const match of pr.body.matchAll(/closes #(\d+)/gi)) {
        const found = issues.get(match[1]!);
        if (found !== undefined && !found.closed) {
          found.closed = true;
          touch(String(found.number));
        }
      }
    },
    prChecks: (_id: string, _requiredOnly: boolean): PrCheck[] => {
      note("prChecks");
      return [{ name: "ci", state: "pass" }];
    },
    prMergeable: (_id: string) => "clean",
    viewIssueCommand: (issueId: string) => `fake issue view ${issueId}`,
    agentGuide: () =>
      "```bash\nfake issue view <编号>   # 看议题 / view a ticket\nfake pr comment <编号>   # 评论 PR / comment on a PR\n```",
  };
}

/** 假沙箱提供者：BindMountSandboxProvider 形状，env 全空、没有沙箱 home。 / The fake sandbox provider: a BindMountSandboxProvider shape with empty env and no sandbox home. */
const FAKE_PROVIDER: sandcastle.SandboxProvider = { name: "fake", env: {}, sandboxHomedir: undefined };

/**
 * implement / review / rebase / fix / re-review 的假会话（假沙箱的 run）：implement 在 worktree 里真提交一个假文件、
 * 写验收说明（不提交），返回 COMPLETE；review 与 re-review 都给 `<verdict>merge</verdict>`、commits 为空——
 * 复审绝不提交（main.ts 取会话前后的 HEAD 对比，提交会被按不通过处理、PR 留着，#72）；rebase 是解冲突会话，
 * 把冲突文件写成解决后的内容、git add 后继续 rebase（GIT_EDITOR=true 免交互）；fix 会话是内联 prompt
 * （main.ts 的 project.texts.fixPrompt），写 fix-applied.md 并真提交，门槛重跑靠这个文件转绿；每次会话把阶段名
 * 记进 sessions（按序），断言 fix / rebase 恰好一次用。其他阶段夹具不支持，直接抛错。
 * The fake implement / review / rebase / fix / re-review sessions (the fake sandbox's run): implement really commits
 * one fake file in the worktree and writes the acceptance notes (uncommitted), returning COMPLETE; review and
 * re-review both answer `<verdict>merge</verdict>` with no commits — a re-review must never commit (main.ts diffs
 * HEAD across the session, and a commit counts as not passing and leaves the PR open, #72); rebase is the
 * conflict-resolution session, rewriting the conflicting file with the resolved content, git add, then continuing the
 * rebase (GIT_EDITOR=true to stay non-interactive); the fix session takes an inline prompt (main.ts's
 * project.texts.fixPrompt), writes fix-applied.md and really commits — that file is what turns the gate rerun green;
 * every session records its phase name into sessions (in order), for asserting fix / rebase ran exactly once.
 * Any other phase throws.
 */
async function fakeSandboxRun(worktreePath: string, sessions: string[], options: sandcastle.SandboxRunOptions): Promise<sandcastle.SandboxRunResult> {
  const file = options.promptFile !== undefined ? basename(options.promptFile) : "";
  if (file === "implement.md") {
    sessions.push("implement");
    const args = options.promptArgs ?? {};
    const title = String(args.ISSUE_TITLE ?? "夹具议题");
    writeFileSync(join(worktreePath, "fake-change.md"), `# ${title}\n\n夹具改动文件（集成测试，全部假数据）。\n`);
    // 验收说明只留在工作区、不提交（main.ts 在关沙箱前从 worktree 读）。 / The notes stay uncommitted in the worktree (main.ts reads them from the worktree before closing the sandbox).
    mkdirSync(join(worktreePath, ".pr-notes"), { recursive: true });
    writeFileSync(join(worktreePath, ".pr-notes", "验收说明.md"), NOTES_MD);
    git(worktreePath, ["add", "fake-change.md"]);
    git(worktreePath, ["commit", "-m", `feat: ${title}`]);
    const sha = git(worktreePath, ["rev-parse", "HEAD"]).trim();
    return { iterations: [], completionSignal: COMPLETE, stdout: `${COMPLETE}\n`, commits: [{ sha }] };
  }
  if (file === "review.md") {
    sessions.push("review");
    return { iterations: [], stdout: "<review-summary>夹具评审通过（假会话）</review-summary>\n<verdict>merge</verdict>\n", commits: [] };
  }
  if (file === "rebase.md") {
    sessions.push("rebase");
    // 解冲突：写与 implement 不同的内容（断言能从 main:fake-change.md 读出「冲突已解决」认出它），add 后继续
    // rebase；GIT_EDITOR=true 免交互编辑器。 / Resolution: write content distinct from implement's (the assertion
    // recognizes it by reading "冲突已解决" out of main:fake-change.md), add, then continue the rebase;
    // GIT_EDITOR=true keeps the editor out of the way.
    writeFileSync(join(worktreePath, "fake-change.md"), "# 冲突已解决（集成测试，全部假数据）\n\nrebase 会话解决后的内容。\n");
    git(worktreePath, ["add", "fake-change.md"]);
    git(worktreePath, ["rebase", "--continue"], { env: { ...process.env, GIT_EDITOR: "true" } });
    return { iterations: [], stdout: "夹具解冲突完成（假会话）\n", commits: [] };
  }
  if (file === "re-review.md") {
    sessions.push("re-review");
    return { iterations: [], stdout: "<review-summary>夹具复审通过（假会话）</review-summary>\n<verdict>merge</verdict>\n", commits: [] };
  }
  if (options.promptFile === undefined && (options.name ?? "").startsWith("fix-")) {
    sessions.push("fix");
    writeFileSync(join(worktreePath, "fix-applied.md"), "# 门槛修复（集成测试，全部假数据）\n\nfix 会话补的假改动。\n");
    git(worktreePath, ["add", "fix-applied.md"]);
    git(worktreePath, ["commit", "-m", "fix: 修复门槛失败"]);
    const sha = git(worktreePath, ["rev-parse", "HEAD"]).trim();
    return { iterations: [], completionSignal: COMPLETE, stdout: `${COMPLETE}\n`, commits: [{ sha }] };
  }
  throw new Error(`夹具没有实现这个阶段的会话：${file === "" ? "(内联 prompt)" : file} / the fixture has no session for this phase: ${file === "" ? "(inline prompt)" : file}`);
}

/**
 * 假 createSandbox：宿主机上真 `git worktree add`（分支已存在时兜底复用），exec 用 runShell 在 worktree 里跑；
 * close 摘掉 worktree、留下分支。返回的 Sandbox 是库的接口形状，main.ts 不知道它是假的。
 * The fake createSandbox: a real host `git worktree add` (falling back to reusing an existing branch), with exec
 * running via runShell inside the worktree; close removes the worktree and keeps the branch. The returned Sandbox
 * matches the library's interface, and main.ts can't tell it's fake.
 */
async function fakeCreateSandbox(repo: TempRepo, sessions: string[], options: sandcastle.CreateSandboxOptions): Promise<sandcastle.Sandbox> {
  const wt = join(repo.root, `wt-${options.branch.replaceAll("/", "-")}`);
  rmSync(wt, { recursive: true, force: true });
  try {
    git(repo.work, ["worktree", "add", "-b", options.branch, wt, options.baseBranch ?? "HEAD"]);
  } catch {
    // 分支已存在（重跑、恢复路径）：直接挂它。残目录与残登记先清。 / The branch exists (a rerun or resume): attach it directly, clearing stale dirs and registrations first.
    try {
      git(repo.work, ["worktree", "add", wt, options.branch]);
    } catch {
      try {
        git(repo.work, ["worktree", "remove", "--force", wt]);
      } catch {
        rmSync(wt, { recursive: true, force: true });
      }
      git(repo.work, ["worktree", "prune"]);
      git(repo.work, ["worktree", "add", wt, options.branch]);
    }
  }
  const removeWorktree = async (): Promise<sandcastle.CloseResult> => {
    try {
      git(repo.work, ["worktree", "remove", "--force", wt]);
    } catch {
      rmSync(wt, { recursive: true, force: true });
    }
    // 夹具不保留任何未提交改动：CloseResult 的 preservedWorktreePath 恒空。
    // The fixture preserves nothing uncommitted: CloseResult's preservedWorktreePath stays unset.
    return {};
  };
  return {
    branch: options.branch,
    worktreePath: wt,
    run: (runOptions) => fakeSandboxRun(wt, sessions, runOptions),
    interactive: async () => {
      throw new Error("夹具不支持交互会话 / the fixture has no interactive sessions");
    },
    exec: (command, execOptions) => runShell(command, { cwd: execOptions?.cwd ?? wt, onLine: execOptions?.onLine, stdin: execOptions?.stdin }),
    close: removeWorktree,
    // asyncDispose 的契约只要 void（await using 的语法糖），复用同一个清理动作即可。
    // asyncDispose's contract only asks for void (the await-using sugar); reusing the same cleanup is fine.
    [Symbol.asyncDispose]: async () => {
      await removeWorktree();
    },
  };
}

/**
 * 假 prep 会话（mainDeps.run 的替身）：从 promptArgs.TASK_ID 取议题号，打 sandcastle:prepped、
 * 在原正文后补一节 `## Implementation guide`（`## ` 标题数不能变少，prepBrokeBody 会查），返回带 branch 的结果。
 * The fake prep session (standing in for mainDeps.run): takes the ticket number from promptArgs.TASK_ID, adds
 * sandcastle:prepped and appends an `## Implementation guide` section to the body (the `## ` heading count must not
 * drop — prepBrokeBody checks), and returns a result carrying the branch.
 */
async function fakePrepRun(forge: MemoryForge, sessions: string[], options: sandcastle.RunOptions): Promise<sandcastle.RunResult> {
  const file = options.promptFile !== undefined ? basename(options.promptFile) : "";
  if (file !== "prep.md") {
    throw new Error(`假 prep 只认 prep.md，收到：${file === "" ? "(内联 prompt)" : file} / the fake prep only knows prep.md, got: ${file === "" ? "(inline prompt)" : file}`);
  }
  sessions.push("prep");
  const id = String((options.promptArgs ?? {}).TASK_ID ?? "");
  if (id === "") throw new Error("prep 的 promptArgs 里没有 TASK_ID / prep's promptArgs carry no TASK_ID");
  forge.addLabel(id, DEFAULT_LABELS.prepped);
  const before = forge.issue(id);
  forge.editIssueBody(id, `${before.body}\n\n## Implementation guide\n\n- 新增一个假文件并写验收说明即可（夹具指引）。`);
  const strategy = options.branchStrategy;
  const branch = strategy !== undefined && strategy.type === "branch" ? strategy.branch : "sandcastle/prep";
  return { iterations: [], completionSignal: COMPLETE, stdout: `${COMPLETE}\n`, commits: [], branch };
}

export type TicketPipeline = {
  /** 临时目录的根（origin 与 work 的父目录；gate-runs 这类测试观测文件放这里，不进 diff）。 / The temp directory's root (parent of origin and work; test observables like gate-runs live here, out of the diff). */
  readonly root: string;
  /** bare origin 仓库的绝对路径（mergePr 的 git 判断跑在这里，测试也用它读合并后的 main）。 / Absolute path of the bare origin repo (where mergePr's git check runs; tests also read the merged main here). */
  readonly origin: string;
  /** work clone 的绝对路径（main.ts 的 cwd）。 / Absolute path of the work clone (main.ts's cwd). */
  readonly work: string;
  readonly forge: MemoryForge;
  /** 假会话按序记下的阶段名（prep / implement / review / fix / re-review），断言 fix 恰好一次用。 / The phase names the fake sessions recorded in order (prep / implement / review / fix / re-review), for asserting fix ran exactly once. */
  readonly sessions: string[];
  /** 把三样假依赖装进 mainDeps（必须在动态 import main.ts 之前调）。 / Install the three fake dependencies into mainDeps (must run before dynamically importing main.ts). */
  install(): void;
  /** 在 work 仓库里跑一条 git 命令（测试断言用）。 / Run one git command in the work repo (for test assertions). */
  git(...args: string[]): { stdout: string; stderr: string; exitCode: number };
  /** 删掉整个临时目录。 / Remove the whole temp directory. */
  cleanup(): void;
};

/**
 * 组装一条议题流水线的全部夹具：临时仓库 + 内存 forge + 三样假依赖，一次调用全部就绪。
 * gateScript 是门槛脚本（可带 `{ROOT}` 占位符，替换成 shellQuote 过的流水线根目录——gate-runs 这类
 * 观测文件写在 worktree 之外就不进 diff），默认 `true` 恒通过（正常路径用例不用配）。
 * onCreatePr 在 PR 开好后调用（#1246）：冲突用例在回调里往 bare origin 的 main 推冲突提交。
 * Assemble every fixture for one ticket pipeline: the temp repo, the in-memory forge and the three fake
 * dependencies, all ready from this one call. gateScript is the gate script and may carry a `{ROOT}` placeholder,
 * replaced with the shell-quoted pipeline root — observables like gate-runs stay outside the worktree and out of
 * the diff. The default `true` always passes (the happy-path case doesn't set it).
 * onCreatePr fires once the PR is open (#1246): the conflict case pushes the conflicting commit onto the bare
 * origin's main from that callback.
 */
export function createTicketPipeline(seed: {
  issue: { number: number; title: string; body: string };
  gateScript?: string;
  onCreatePr?: () => void;
}): TicketPipeline {
  const repo = createTempRepo();
  const sessions: string[] = [];
  const forge = createMemoryForge(seed.issue, { origin: repo.origin, onCreatePr: seed.onCreatePr });
  // loadProject 替身：直接给 resolveProject 喂全显式配置（自定义沙箱 → 不查 podman；门槛/安装/typecheck 全是 `true`）。
  // The loadProject stand-in: feed resolveProject a fully explicit config (a custom sandbox → no podman checks; gate /
  // install / typecheck are all `true`).
  const fakeLoadProject = async (): Promise<Project> =>
    resolveProject({
      forge,
      remote: "origin",
      baseBranch: "main",
      syncBranches: false,
      autoMerge: true,
      mergeMethod: "rebase",
      language: "zh",
      maxParallel: 1,
      pollIntervalMs: 50,
      maxIdlePolls: 1,
      // 兜底完整测试别在用例里触发：间隔放大到一小时。 / Never trigger the fallback full test inside the case: stretch the interval to an hour.
      mainCheckEvery: 3_600_000,
      install: { onSandboxReady: "true" },
      isolation: { env: () => ({}) },
      gate: { script: () => (seed.gateScript ?? "true").replaceAll("{ROOT}", shellQuote(repo.root)), testFile: /\.test\.ts$/, typecheck: "true" },
      sandbox: () => FAKE_PROVIDER,
    });
  const fakeCreateSandboxForRepo = (options: sandcastle.CreateSandboxOptions) => fakeCreateSandbox(repo, sessions, options);
  const fakeRun = (options: sandcastle.RunOptions) => fakePrepRun(forge, sessions, options);
  const install = (): void => {
    // sandcastle.run 是重载函数，假件只走普通档，收窄成 unknown 再断言（测试夹具的例外，注释写明）。
    // sandcastle.run is an overloaded function and the fake only exercises the plain one — narrowed via unknown first
    // (a fixture exception, noted here).
    setMainDeps({
      loadProject: fakeLoadProject,
      createSandbox: fakeCreateSandboxForRepo,
      run: fakeRun as unknown as typeof sandcastle.run,
    });
  };
  return {
    root: repo.root,
    origin: repo.origin,
    work: repo.work,
    forge,
    sessions,
    install,
    git: (...args: string[]) => {
      const stdout = git(repo.work, args);
      return { stdout, stderr: "", exitCode: 0 };
    },
    cleanup: () => {
      rmSync(repo.root, { recursive: true, force: true });
    },
  };
}
