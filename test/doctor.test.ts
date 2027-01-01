// doctor：在 onboard 刚生成的项目上跑，逐项给出结论；--fix 补建缺的标签、按 Containerfile 建缺的镜像。
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, beforeEach } from "vitest";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import { claimMarker, claimant } from "../src/claim.ts";
import { detectProject } from "../src/detect.ts";
import { type Check, diagnose, e2eGateWarning, formatChecks, gitlabRunnerCheck, type Runner } from "../src/doctor.ts";
import { githubForge } from "../src/forges/github.ts";
import { gitlabForge } from "../src/forges/gitlab.ts";
import { buildImageArgs, containerfileHash, IMAGE_LABEL } from "../src/lifecycle.ts";
import { installFiles, installGlobalSkill } from "../src/onboard.ts";
import { VERSION } from "../src/version.ts";
import { DEFAULT_LABELS } from "../src/profile.ts";
import { trySh, type TryResult } from "../src/shell.ts";
import { setTermLanguage } from "../src/term.ts";
import { nodeRepo, pythonRepo } from "./fixtures.ts";

/** runner 给 podman info 的 GraphRoot 假路径。 / The fake GraphRoot path the runner returns for podman info. */
const STORE_PATH = "/var/lib/containers/storage";

/** 凭据读取路径检查里 remote 默认的干净 URL；remoteUrl=null 模拟没有该 remote（get-url 失败）。 / The clean default remote URL for the credential-read-path checks; remoteUrl=null simulates a missing remote (get-url fails). */
const CLEAN_URL = "https://github.com/acme/shop.git";

/** git 本地命令真跑；连远端和 podman 的换成假的（label 是 image inspect 返回的 `sandpipe.containerfile` 值，缺省当作没打）。hostRes 是机器资源检查问的 `{{.Host.CPUs}} {{.Host.MemTotal}}` 输出，不给时回 arm64（解析不出 → 该行不出现）。 / git commands run for real; remote and podman calls are faked (label is the `sandpipe.containerfile` value from image inspect, absent by default). hostRes is what the machine-resources check's `{{.Host.CPUs}} {{.Host.MemTotal}}` probe returns; without it the runner answers arm64 (unparseable → no row). */
const runner =
  (opts: { image: boolean; pushed?: boolean; label?: string; remoteUrl?: string | null; aws?: { version?: boolean; ls?: boolean }; hostRes?: string; glabRunners?: string | null }): Runner =>
  (cmd, args) => {
    if (cmd === "git" && args[2] === "remote") {
      if (opts.remoteUrl === null) return { ok: false, out: "" };
      return { ok: true, out: `${opts.remoteUrl ?? CLEAN_URL}\n` };
    }
    if (cmd === "git" && args.includes("ls-remote")) return { ok: true, out: "abc\trefs/heads/main" };
    // git show origin/main:<文件>：默认当作已推送，返回工作区里的内容
    if (cmd === "git" && args.includes("show")) {
      if (opts.pushed === false) return { ok: false, out: "fatal: invalid object name 'origin/main'" };
      return { ok: true, out: readFileSync(join(args[1]!, args.at(-1)!.split(":")[1]!), "utf8") };
    }
    if (cmd === "podman") {
      if (args[0] === "image" && args[1] === "inspect") return { ok: true, out: opts.label ?? "" };
      // 磁盘预检要量的容器存储路径（假路径，配假 statfs 用）
      if (args[0] === "info" && args.includes("{{.Store.GraphRoot}}")) return { ok: true, out: `${STORE_PATH}\n` };
      // 机器资源检查的 CPU / 内存探针（格式串是整个一个参数，得按子串认）
      // The machine-resources check's CPU / memory probe (the format string is one whole argument, so match by substring)
      if (args[0] === "info" && args.some((a) => a.includes("{{.Host.CPUs}}"))) return { ok: true, out: opts.hostRes ?? "arm64" };
      return args[0] === "image" ? { ok: opts.image, out: "" } : { ok: true, out: "arm64" };
    }
    // 配了 agentApp 时 doctor 照 main.ts 的写法经 run 取仓库名（签安装 token 要用），不能真跑 gh
    // With agentApp configured, doctor fetches the repository name via run (as in main.ts, needed to mint installation tokens); it must not really run gh
    if (cmd === "gh") return { ok: true, out: "acme/shop\n" };
    // GitLab Runner 检查的 glab 查询（#1099）按注入的结果回，不能真跑 glab；null 模拟命令失败
    // The GitLab runner check's glab query (#1099) answers per the injected value and must not really run glab; null simulates a failing command
    if (cmd === "glab") return opts.glabRunners === null ? { ok: false, out: "" } : { ok: true, out: opts.glabRunners ?? "[]" };
    // 产物 S3 镜像那一行（配了 artifacts.s3 才会问）：--version 和 s3 ls 按注入的结果回，不能真跑 aws
    // The artifact-S3-mirror row (asked only with artifacts.s3 configured): --version and s3 ls answer per the injected result; aws must not really run
    if (cmd === "aws") {
      if (args[0] === "--version") return { ok: opts.aws?.version ?? true, out: "aws-cli/2.17.0 Python/3.12" };
      return { ok: opts.aws?.ls ?? true, out: "" };
    }
    return trySh(cmd, args);
  };

/**
 * tokenOk=false 时用 .env 的 token 调 gh api 返回 403（模拟 token 没给 Pull requests 权限）；
 * tokenOk="issues404" 时 issue 探针返回 404（模拟 fine-grained token 选不到个人账号下的仓库，#460）。
 * issues 是 listOpenIssues 按接入标签（Sandcastle）返回的 open 议题（REST 列表接口，#866），mainBroken 是按 sandcastle:main-broken 返回的议题号；
 * missing 里的编号 issue view 报不存在，failing 里的报网络错误，其他返回 OPEN。
 * comments 是「其他控制进程」一节按号读的议题评论（{body, login, bot}，与 github forge 的 issueComments 同构）。
 * logins 是 agent 身份检查的两边登录名（#191）：api user 不带 env 是 viewerLogin（宿主机，host），带 GH_TOKEN 是
 * tokenLogin（agent，agent）；默认两边不同，doctor 才全绿。
 */
function fakeGh(
  labels: string[],
  created: string[][],
  tokenOk: boolean | "issues404" = true,
  tickets: {
    issues?: { number: number; body: string }[];
    mainBroken?: number[];
    missing?: number[];
    failing?: number[];
    listError?: boolean;
    comments?: Record<number, { body: string; login: string; bot?: boolean }[]>;
  } = {},
  logins: { host?: string; agent?: string } = {},
) {
  return githubForge((args, env) => {
    if (args[0] === "auth") return "";
    if (args[0] === "repo") return args.includes(".nameWithOwner") ? "acme/shop" : "acme/shop WRITE";
    if (args[0] === "api") {
      // gh api user：doctor 的 agent 身份检查查两边登录名（viewerLogin 不带 env、tokenLogin 带 token）
      // gh api user: doctor's agent identity check looks up both logins (viewerLogin without env, tokenLogin with the token)
      if (args[1] === "user") return env?.GH_TOKEN ? (logins.agent ?? "agent-bot[bot]") : (logins.host ?? "kobe4cn");
      // 这两个 api 不带 token 跑（issueComments / repoPermission），必须排在「没用 .env 的 token」那条之前
      // These two api calls carry no token (issueComments / repoPermission) and must answer before the "not the .env token" throw
      const commentsPath = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/comments$/.exec(args[1] ?? "");
      if (commentsPath)
        return (tickets.comments?.[Number(commentsPath[1])] ?? []).map((c) => JSON.stringify({ body: c.body, login: c.login, bot: c.bot === true })).join("\n");
      if (/^repos\/\{owner\}\/\{repo\}\/collaborators\/[^/]+\/permission$/.test(args[1] ?? "")) return "write";
      // listOpenIssues 的 REST 列表（#866）也不带 token 跑，同样要排在「没用 .env 的 token」那条之前；
      // listOpenIssues 第一页带 -i（#872），回放要按「响应头 + 空行 + 正文」的形状给。
      // The REST issues list of listOpenIssues (#866) also runs without a token, so it must answer before the
      // "not the .env token" throw; the first page goes out with -i (#872), so the replay must use the
      // "headers + blank line + body" shape.
      if (/^repos\/\{owner\}\/\{repo\}\/issues\?labels=/.test(args[1] ?? "")) {
        if (tickets.listError) throw new Error("issue list 超时");
        // doctor 只按单标签查 open 议题：接入标签走 issues，sandcastle:main-broken 走 mainBroken，两边互不串
        const label = decodeURIComponent(/labels=([^&]+)/.exec(args[1] ?? "")?.[1] ?? "");
        const list = label === "sandcastle:main-broken" ? (tickets.mainBroken ?? []).map((n) => ({ number: n, body: "无" })) : (tickets.issues ?? []);
        const body = list
          .map((i) =>
            JSON.stringify({ number: i.number, title: `议题 ${i.number}`, body: i.body, labels: [label], updatedAt: "2026-11-26T00:00:00Z", login: "alice", bot: false, assignees: [] }),
          )
          .join("\n");
        return ['HTTP/2.0 200 OK', 'Etag: W/"doctor"', '', body].join("\n");
      }
      if (env?.GH_TOKEN !== "x" && env?.GH_TOKEN !== "y") throw new Error(`没用 .env 的 token：${env?.GH_TOKEN}`);
      if (tokenOk === "issues404" && args[1]!.includes("/issues")) throw Object.assign(new Error("gh"), { stderr: "HTTP 404: Not Found" });
      if (tokenOk === false && args[1]!.includes("/pulls")) throw Object.assign(new Error("gh"), { stderr: "HTTP 403: Resource not accessible by personal access token" });
      return "";
    }
    if (args[0] === "label" && args[1] === "list") return labels.join("\n");
    if (args[0] === "label" && args[1] === "create") {
      created.push(args);
      return "";
    }
    if (args[0] === "issue" && args[1] === "view") {
      const m = Number(args[2]);
      if (tickets.missing?.includes(m))
        throw Object.assign(new Error("gh"), { stderr: `GraphQL: Could not resolve to an issue or pull request with the number of ${m}.` });
      if (tickets.failing?.includes(m)) throw new Error("connection reset");
      return "OPEN";
    }
    throw new Error(`没料到的 gh ${args.join(" ")}`);
  });
}

const levels = (checks: { name: string; level: string }[]) => Object.fromEntries(checks.map((c) => [c.name, c.level]));

describe("diagnose", () => {
  it("onboard 刚生成：草稿 PROJECT.md 警告，没有 .env、缺标签、没有镜像都不通过；补齐后全过", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const env = {} as NodeJS.ProcessEnv;
    const created: string[][] = [];

    const first = await diagnose({ cwd: root, env, run: runner({ image: false }), forge: fakeGh(["bug"], created) });
    expect(levels(first)).toEqual({
      仓库: "ok",
      配置: "ok",
      宿主机依赖: "ok",
      // 探测到服务时生成的 isolation.env 读项目根的 .env，刚 onboard 时还没有
      "宿主机 env 文件": "warn",
      "PROJECT.md": "warn",
      // nodeRepo 有 react，草稿不生成浏览器验收
      浏览器验收: "warn",
      // 门槛也没接 e2e（nodeRepo 没有 test:e2e script）
      "浏览器 e2e": "warn",
      // #794 起 doctor 检查 PROJECT.md 里的测试命令写法；onboard 草稿默认安静写法，这一项是 ok
      // Since #794 doctor checks the test commands in PROJECT.md; onboard drafts are quiet by default, so this row is ok
      测试命令输出: "ok",
      // onboard 生成的配置 autoMerge: false
      合并条件: "ok",
      受保护路径: "ok",
      花费上限: "ok",
      运行策略: "ok",
      "运行策略 timeouts.idle": "ok",
      // S05d4 起 onboard 预填 credentials.allow 的 gate 空清单，多出这一行（默认 Podman 上已实施）
      // Since S05d4 onboard prefills credentials.allow with an empty gate list, this row appears (implemented on the default Podman)
      "运行策略 credentials.allow": "ok",
      // #312 起 onboard 还预填 credentials.deny（review / re-review 去掉 forge token），多出这一行
      // Since #312 onboard also prefills credentials.deny (review / re-review drop the forge token), so this row appears
      "运行策略 credentials.deny": "ok",
      // #408 起 onboard 默认写 mounts minimal，多出这一行（nodeRepo 有 compose 服务，网络留 default、按未配不产生条目）
      // Since #408 onboard defaults to mounts minimal, so this row appears (nodeRepo has compose services, the network stays default and yields no row, counted as unset)
      "运行策略 mounts.mode": "ok",
      // 刚 onboard 还没有 .env：全集只有 Claude 两键加 forge 的 token 键
      "运行策略 凭据 prep": "ok",
      "运行策略 凭据 implement": "ok",
      // #773 起 verify 是凭据阶段（没写清单时继承 implement），doctor 也列它一行 / Since #773 verify is a credential phase (inheriting implement without its own list), doctor lists it too
      "运行策略 凭据 verify": "ok",
      "运行策略 凭据 review": "ok",
      "运行策略 凭据 revise": "ok",
      "运行策略 凭据 fix": "ok",
      "运行策略 凭据 rebase": "ok",
      "运行策略 凭据 re-review": "ok",
      // #706 起 accept 是凭据阶段，doctor 也列它一行 / Since #706 accept is a credential phase, doctor lists it too
      "运行策略 凭据 accept": "ok",
      "运行策略 凭据 gate": "ok",
      "挂载 prep": "ok",
      "挂载 议题（implement / review / revise / fix / re-review / 门槛 / rebase）": "ok",
      "挂载 main 兜底检查": "ok",
      "网络（所有阶段）": "ok",
      "凭据读取路径 私钥": "ok",
      "凭据读取路径 remote URL": "ok",
      项目知识: "warn",
      "models.json": "ok",
      ".env": "fail",
      // 没设范围也不要求：按「处理所有 Sandcastle 议题」通过
      分议题范围: "ok",
      "平台（github）": "ok",
      // .env 还没有：没有 agent token 可查，这一项报 ok（缺 token 由 .env 那一项报）
      "agent 身份": "ok",
      标签: "fail",
      "Blocked by": "ok",
      // 刚 onboard 的项目没有开着的 main-broken 议题
      "main 兜底测试": "ok",
      // 没有 Sandcastle 议题，也就没有别的机器的认领
      "其他控制进程": "ok",
      远端分支: "ok",
      沙箱镜像: "fail",
      编辑器类型: "ok",
      "上下文 hook": "ok",
      ".gitignore": "ok",
      "Claude 文件": "ok",
      已推送: "ok",
    });
    const text = formatChecks(first);
    // #1258 起 .env 路径走 sandcastleFile（解析出的完整路径）
    // Since #1258 the .env path goes through sandcastleFile (the resolved full path)
    expect(text).toContain(`cp ${join(root, ".sandcastle/.env.example")} ${join(root, ".sandcastle/.env")}`);
    expect(text).toMatch(/podman build -t \S+ --label sandpipe\.containerfile=[0-9a-f]{64} -f \.sandcastle\/Containerfile \.sandcastle/);
    expect(text).toContain("doctor --fix");

    // .env 里只有 GH_TOKEN：缺 Claude 凭据
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\n");
    const second = await diagnose({ cwd: root, env, run: runner({ image: true }), forge: fakeGh(["bug"], created) });
    expect(second.find((c) => c.name === ".env")).toMatchObject({
      level: "fail",
      detail: expect.stringContaining("CLAUDE_CODE_OAUTH_TOKEN"),
    });

    // 值空着、取宿主机环境变量也算；--fix 建好全部标签（镜像的 label 与当前 Containerfile 一致，--fix 才不会去重建）
    // 有页面还要把 e2e 接进门槛（「浏览器 e2e」一项才不警告）：先加 script，再把已生成的配置里 gate 末尾接上
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=\n");
    const pkg = join(root, "package.json");
    const json = JSON.parse(readFileSync(pkg, "utf8")) as { scripts: Record<string, string> };
    json.scripts["test:e2e"] = "playwright test";
    writeFileSync(pkg, JSON.stringify(json));
    const gate = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(gate, readFileSync(gate, "utf8").replace(`&& pnpm test",`, `&& pnpm test && pnpm test:e2e",`));
    const third = await diagnose({
      cwd: root,
      env: { CLAUDE_CODE_OAUTH_TOKEN: "t" },
      run: runner({ image: true, label: containerfileHash(join(root, ".sandcastle/Containerfile")) }),
      forge: fakeGh(["bug", "Sandcastle"], created),
      fix: true,
    });
    expect(third.filter((c) => c.level === "fail")).toEqual([]);
    expect(created.map((a) => a[2])).toEqual(Object.values(DEFAULT_LABELS).filter((l) => l !== "Sandcastle"));
  });

  it(".env 没被 git 忽略直接不通过", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.gitignore"), "logs/\n");
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(Object.values(DEFAULT_LABELS), []) });
    expect(checks.find((c) => c.name === ".env")).toMatchObject({ level: "fail", detail: expect.stringContaining("没被 git 忽略") });
  });
});

/** nodeRepo 有 react（探测到网页界面），准备好的项目要写上浏览器验收。 */
const BROWSER_SECTION = "\n## 浏览器验收\n\n1. 起服务：`pnpm dev --port 5180 &`，等 curl 通。\n";

/** onboard 生成、.env 填好、PROJECT.md 写完（去掉「待补」）、门槛接了 e2e 的项目。 */
function readyRepo() {
  const root = nodeRepo();
  // 有页面的项目门槛要跑 e2e（doctor 有「浏览器 e2e」一项）：加 test:e2e script，installFiles 生成的 gate 会接上
  const pkg = join(root, "package.json");
  const json = JSON.parse(readFileSync(pkg, "utf8")) as { scripts: Record<string, string> };
  json.scripts["test:e2e"] = "playwright test";
  writeFileSync(pkg, JSON.stringify(json));
  installFiles(root, detectProject(root));
  writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
  writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/app\n");
  const doc = join(root, ".sandcastle/PROJECT.md");
  writeFileSync(doc, readFileSync(doc, "utf8").replace(/<!--[\s\S]*?-->/g, "") + BROWSER_SECTION);
  writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
  return root;
}
/** 把 readyRepo 生成的 gate 里的 e2e 命令换掉（replacement 为空即去掉），模拟门槛没跑 e2e / 用别的写法跑。 / Swaps the e2e command out of the gate readyRepo generated (an empty replacement drops it): the gate without e2e, or running it another way. */
const gateWithoutE2e = (root: string, replacement = "") => {
  const config = join(root, ".sandcastle/sandcastle.config.ts");
  writeFileSync(config, readFileSync(config, "utf8").replace(" && pnpm test:e2e", replacement ? ` && ${replacement}` : ""));
  return root;
};
const check = (checks: Check[], name: string) => checks.find((c) => c.name === name);
const allLabels = Object.values(DEFAULT_LABELS);

/**
 * GitLab 的假 forge（#192）：api user 不带 env 回宿主机登录名（viewerLogin）、带 GITLAB_TOKEN 回 agent 登录名
 * （tokenLogin）；checkAccess / checkAgentToken / listLabels 的输出形状照 test/forge-gitlab.test.ts，其余调用回空。
 */
const fakeGlab = (labels: string[], logins: { host?: string; agent?: string } = {}) =>
  gitlabForge((args, env) => {
    if (args[0] === "auth") return "";
    const path = args[1] ?? "";
    if (path === "user") return JSON.stringify({ username: env?.GITLAB_TOKEN ? (logins.agent ?? "agent-bot") : (logins.host ?? "kobe4cn") });
    if (path === "projects/:id") return JSON.stringify({ path_with_namespace: "acme/shop", permissions: { project_access: { access_level: 40 }, group_access: null } });
    if (path.startsWith("projects/:id/labels")) return labels.map((l) => JSON.stringify({ name: l })).join("\n");
    return "";
  });

/** 现生成一对 RSA 密钥，私钥 PEM 写进仓库根（keyDir 另给时写到那里，仓库外的用例用），返回配置里 agentApp 的字段（botLogin 默认和宿主机不同）。 / Generates a fresh RSA pair, writes the private-key PEM into the repo root (or keyDir when given, for the outside-the-repo case), and returns the agentApp fields for the config (botLogin differs from the host by default). */
function agentApp(root: string, botLogin = "sandcastle-agent[bot]", keyDir?: string) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPath = join(keyDir ?? root, "agent-key.pem");
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  return { appId: 5970931, installationId: 186949070, privateKeyPath, botLogin };
}

/** 假 agentFetch：签安装 token 的接口回一个未过期的 token（"x" 能过 fakeGh 的 checkAgentToken）；status 非 200 时回 message。 / Fake agentFetch: the token-minting endpoint returns an unexpired token ("x" passes fakeGh's checkAgentToken); non-200 returns the message. */
const mintFetch = (status = 200) =>
  (async () =>
    new Response(JSON.stringify(status === 200 ? { token: "x", expires_at: "2099-01-01T00:00:00Z" } : { message: "Bad credentials" }), { status })) as typeof fetch;

/** 把一段字段插进生成的配置（agentLogin、agentApp 等）。 / Insert fields (agentLogin, agentApp etc.) into the generated config. */
const withConfig = (root: string, insert: string) => {
  const config = join(root, ".sandcastle/sandcastle.config.ts");
  writeFileSync(config, readFileSync(config, "utf8").replace("export default defineProject({", `export default defineProject({\n  ${insert},`));
};

describe("diagnose：--fix 建镜像", () => {
  /** 记录收到的参数的假 build；ok=false 时 out 是多行 stderr。 */
  const fakeBuild = (ok: boolean, out = "Error: registries.conf: invalid TOML\n第二行\n第三行\n第四行\n第五行\n第六行\n") => {
    const calls: string[][] = [];
    return { calls, build: (args: string[]) => (calls.push(args), { ok, out }) };
  };

  it("fix 且镜像缺失：按 Containerfile 建镜像，参数带哈希 label，成功后该项 ok", async () => {
    const root = readyRepo();
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: false }), forge: fakeGh(allLabels, []), fix: true, build });
    const containerfile = join(root, ".sandcastle/Containerfile");
    expect(calls).toEqual([["build", "-t", defaultImageName(root), "--label", `${IMAGE_LABEL}=${containerfileHash(containerfile)}`, "-f", containerfile, join(root, ".sandcastle")]]);
    expect(check(checks, "沙箱镜像")).toMatchObject({ level: "ok", detail: expect.stringContaining("建好了镜像") });
  });

  it("不带 fix：不调 build，fail 并给带哈希 label 的构建命令", async () => {
    const root = readyRepo();
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: false }), forge: fakeGh(allLabels, []), build });
    expect(calls).toEqual([]);
    expect(check(checks, "沙箱镜像")).toMatchObject({
      level: "fail",
      detail: expect.stringContaining("没有镜像"),
      fix: expect.stringMatching(/podman build -t \S+ --label sandpipe\.containerfile=[0-9a-f]{64} -f \.sandcastle\/Containerfile \.sandcastle/),
    });
  });

  it("podman 用不了：照旧 fail，不尝试构建", async () => {
    const root = readyRepo();
    const { calls, build } = fakeBuild(true);
    const run: Runner = (cmd, args) =>
      cmd === "podman" ? { ok: false, out: "Cannot connect to Podman\nmore" } : runner({ image: true })(cmd, args);
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []), fix: true, build });
    expect(calls).toEqual([]);
    expect(check(checks, "沙箱镜像")).toMatchObject({ level: "fail", detail: "podman 用不了：Cannot connect to Podman" });
  });

  it("配了 artifacts.s3：aws 可用、列得出桶时 ok", async () => {
    const root = readyRepo();
    withConfig(root, 'artifacts: { s3: { bucket: "artifacts", prefix: "prod", region: "us-east-1" } }');
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "产物 S3 镜像")).toMatchObject({ level: "ok", detail: "s3://artifacts" });
  });

  it("配了 artifacts.s3：aws 用不了时 fail，detail 给 stderr 首行", async () => {
    const root = readyRepo();
    withConfig(root, 'artifacts: { s3: { bucket: "artifacts" } }');
    const run: Runner = (cmd, args) =>
      cmd === "aws" ? { ok: false, out: "command not found: aws\nmore" } : runner({ image: true })(cmd, args);
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "产物 S3 镜像")).toMatchObject({ level: "fail", detail: "aws 用不了：command not found: aws" });
  });

  it("配了 artifacts.s3：桶列不出时 fail，detail 带 stderr 首行", async () => {
    const root = readyRepo();
    withConfig(root, 'artifacts: { s3: { bucket: "artifacts", region: "us-east-1" } }');
    const run: Runner = (cmd, args) =>
      cmd === "aws" && args[0] === "s3" ? { ok: false, out: "An error occurred (NoSuchBucket) when calling the ListObjectsV2 operation: The specified bucket does not exist" } : runner({ image: true })(cmd, args);
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "产物 S3 镜像")).toMatchObject({
      level: "fail",
      detail: "列不出桶 artifacts：An error occurred (NoSuchBucket) when calling the ListObjectsV2 operation: The specified bucket does not exist",
    });
  });

  it("不配 artifacts.s3：没有这一行，一次 aws 都不跑", async () => {
    const root = readyRepo();
    const awsCalls: string[][] = [];
    const run: Runner = (cmd, args) => {
      if (cmd === "aws") {
        awsCalls.push(args);
        return { ok: false, out: "should not run" };
      }
      return runner({ image: true })(cmd, args);
    };
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "产物 S3 镜像")).toBeUndefined();
    expect(awsCalls).toEqual([]);
  });

  it("英文文案：配了 artifacts.s3 时行名和文案都是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    withConfig(root, 'artifacts: { s3: { bucket: "artifacts" } }');
    const run: Runner = (cmd, args) =>
      cmd === "aws" ? { ok: false, out: "command not found: aws" } : runner({ image: true })(cmd, args);
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "Artifact S3 mirror")).toMatchObject({ level: "fail", detail: "aws isn't usable: command not found: aws" });
  });

  it("构建失败：fail，detail 给 stderr 的前几行，fix 给构建命令", async () => {
    const root = readyRepo();
    const { build } = fakeBuild(false);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: false }), forge: fakeGh(allLabels, []), fix: true, build });
    const c = check(checks, "沙箱镜像");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.detail).toContain("registries.conf");
    expect(c?.detail).toContain("第五行");
    expect(c?.detail).not.toContain("第六行");
    expect(c?.fix).toMatch(/podman build -t \S+ --label sandpipe\.containerfile=[0-9a-f]{64}/);
  });

  it("配置里自定义了 sandbox：不建镜像", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("export default defineProject({", "export default defineProject({\n  sandbox: () => ({}) as never,"));
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: false }), forge: fakeGh(allLabels, []), fix: true, build });
    expect(calls).toEqual([]);
    expect(check(checks, "沙箱镜像")).toMatchObject({ level: "ok", detail: expect.stringContaining("自定义") });
  });

  it("镜像缺失且没有 Containerfile：fix 也不建，照旧提示先跑 onboard", async () => {
    const root = readyRepo();
    rmSync(join(root, ".sandcastle/Containerfile"));
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: false }), forge: fakeGh(allLabels, []), fix: true, build });
    expect(calls).toEqual([]);
    expect(check(checks, "沙箱镜像")).toMatchObject({ level: "fail", fix: expect.stringContaining("先跑 onboard") });
  });

  it("镜像在但 label 对不上当前 Containerfile（含没 label）：不带 fix 报 warn，提示 doctor --fix，不构建", async () => {
    const root = readyRepo();
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), build });
    const c = check(checks, "沙箱镜像");
    expect(calls).toEqual([]);
    expect(c).toMatchObject({ level: "warn", detail: "Containerfile 改过，镜像过期" });
    expect(c?.fix).toContain("sandpipe doctor --fix");
  });

  it("镜像在且过期：带 fix 按当前 Containerfile 重建，成功后该项 ok（重建了镜像）", async () => {
    const root = readyRepo();
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), fix: true, build });
    const containerfile = join(root, ".sandcastle/Containerfile");
    expect(calls).toEqual([["build", "-t", defaultImageName(root), "--label", `${IMAGE_LABEL}=${containerfileHash(containerfile)}`, "-f", containerfile, join(root, ".sandcastle")]]);
    expect(check(checks, "沙箱镜像")).toMatchObject({ level: "ok", detail: expect.stringContaining("重建了镜像") });
  });

  it("镜像在且过期：带 fix 重建失败 fail，detail 给 stderr 前几行、fix 给构建命令", async () => {
    const root = readyRepo();
    const { build } = fakeBuild(false);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), fix: true, build });
    const c = check(checks, "沙箱镜像");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.detail).toContain("registries.conf");
    expect(c?.fix).toMatch(/podman build -t \S+ --label sandpipe\.containerfile=[0-9a-f]{64}/);
  });

  it("镜像在、label 与当前 Containerfile 一致：照旧 ok", async () => {
    const root = readyRepo();
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({
      cwd: root,
      env: {},
      run: runner({ image: true, label: containerfileHash(join(root, ".sandcastle/Containerfile")) }),
      forge: fakeGh(allLabels, []),
      fix: true,
      build,
    });
    expect(calls).toEqual([]);
    expect(check(checks, "沙箱镜像")).toMatchObject({ level: "ok" });
  });

  it("镜像在且过期（英文项目）：不带 fix 的警告文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const { calls, build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), build });
    expect(calls).toEqual([]);
    const c = check(checks, "Sandbox image");
    expect(c).toMatchObject({ level: "warn", detail: expect.stringContaining("The Containerfile changed") });
    expect(c?.fix).toContain("sandpipe doctor --fix");
  });

  it("fix 建成功（英文项目）：文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const { build } = fakeBuild(true);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: false }), forge: fakeGh(allLabels, []), fix: true, build });
    expect(check(checks, "Sandbox image")).toMatchObject({ level: "ok", detail: expect.stringContaining("built the image") });
  });

  it("cli help 中英写明 --fix 也建缺的镜像", () => {
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("[--fix] 缺的标签和镜像直接建上");
    expect(cli).toContain("[--fix] create missing labels and the image");
  });
});

describe("diagnose：项目知识", () => {
  const knowledge = async (content: string | null) => {
    const root = readyRepo();
    const file = join(root, ".sandcastle/OPEN-QUESTIONS.md");
    if (content === null) rmSync(file);
    else writeFileSync(file, content);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    return check(checks, "项目知识");
  };

  it("清单还有 2 条：警告，提示 /fill-project-docs", async () => {
    const c = await knowledge("# 缺口清单\n\n- [规范] 错误怎么处理 → PROJECT.md\n- [意图] 为什么不用 ORM → docs/adr/\n");
    expect(c).toMatchObject({ level: "warn", detail: expect.stringContaining("2") });
    expect(c?.detail).toContain("/fill-project-docs");
  });

  it("清单只有标题：通过", async () => {
    expect((await knowledge("# 缺口清单\n"))?.level).toBe("ok");
  });

  it("清单不存在：警告，提示 onboard --questions-only", async () => {
    expect(await knowledge(null)).toMatchObject({ level: "warn", fix: expect.stringContaining("sandpipe onboard --questions-only") });
  });

  it("清单格式错：警告（不是不通过），指出行号", async () => {
    expect(await knowledge("# 缺口清单\n随手写的一行\n")).toMatchObject({ level: "warn", detail: expect.stringContaining("第 2 行") });
  });

  it("没有 PROJECT.md：不做这项检查", async () => {
    const root = readyRepo();
    rmSync(join(root, ".sandcastle/PROJECT.md"));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "项目知识")).toBeUndefined();
  });
});

describe("diagnose：浏览器验收", () => {
  const run = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  it("有网页界面、PROJECT.md 没有这一节：警告，指向 config 文档", async () => {
    const root = readyRepo();
    const doc = join(root, ".sandcastle/PROJECT.md");
    const before = readFileSync(doc, "utf8");
    expect(before).toContain(BROWSER_SECTION);
    writeFileSync(doc, before.replace(BROWSER_SECTION, ""));
    const checks = await run(root);
    expect(check(checks, "浏览器验收")).toMatchObject({
      level: "warn",
      detail: expect.stringMatching(/网页界面.*改页面的议题会留给人看.*onboard.*docs\/config\.zh-CN\.md/),
    });
    // PROJECT.md 那一项不再拼浏览器验收的文字
    expect(check(checks, "PROJECT.md")?.detail).not.toContain("浏览器验收");
  });

  it("有网页界面、有这一节：通过", async () => {
    expect(check(await run(readyRepo()), "浏览器验收")?.level).toBe("ok");
  });

  it("没有网页界面但配了 browser.pagePaths、PROJECT.md 没有这一节：同样警告", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  autoMerge: false,", "  autoMerge: false,\n  browser: { pagePaths: [/\\.tsx$/] },"));
    // 这个夹具是英文项目，检查项名和文案都是英文
    expect(check(await run(root), "Browser check")).toMatchObject({ level: "warn", detail: expect.stringMatching(/browser\.pagePaths.*onboard.*docs\/config\.md/) });
  });

  it("没有网页界面：没有这一项", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    expect(check(await run(root), "浏览器验收")).toBeUndefined();
  });
});

describe("diagnose：测试命令输出", () => {
  const run = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  it("PROJECT.md 里的测试命令缺安静写法：警告，列出哪几条和改法，不进退出码", async () => {
    const root = readyRepo();
    const doc = join(root, ".sandcastle/PROJECT.md");
    writeFileSync(
      doc,
      readFileSync(doc, "utf8").replace(
        "- 跑单个测试文件：`npx vitest run <file> --reporter=dot`",
        "- 跑单个测试文件：`npx vitest run <file>`\n- e2e：`npx playwright test`",
      ),
    );
    const checks = await run(root);
    const c = check(checks, "测试命令输出");
    expect(c).toMatchObject({ level: "warn", detail: expect.stringContaining("npx vitest run <file>") });
    expect(c?.detail).toContain("npx playwright test");
    expect(c?.fix).toContain("--reporter=dot");
    expect(c?.fix).toContain("--reporter=line");
    // 只告警：退出码只看 fail（#771 决定 4）/ Warn only: the exit code only counts fail (#771 decision 4)
    expect(checks.filter((x) => x.level === "fail").map((x) => x.name)).not.toContain("测试命令输出");
  });

  it("全是安静写法（onboard 草稿就是）：ok", async () => {
    expect(check(await run(readyRepo()), "测试命令输出")?.level).toBe("ok");
  });

  it("认不出 runner（mocha、go test、光秃秃的 npm run）：ok", async () => {
    const root = readyRepo();
    const doc = join(root, ".sandcastle/PROJECT.md");
    writeFileSync(
      doc,
      readFileSync(doc, "utf8").replace("- 跑单个测试文件：`npx vitest run <file> --reporter=dot`", "- 跑单个测试文件：`npx mocha <file>`\n- 兜底：`npm run test`"),
    );
    expect(check(await run(root), "测试命令输出")?.level).toBe("ok");
  });

  it("反引号里只有工具名一个词（`vitest`）：不算命令，不告警", async () => {
    const root = readyRepo();
    const doc = join(root, ".sandcastle/PROJECT.md");
    writeFileSync(
      doc,
      readFileSync(doc, "utf8").replace(
        "- 跑单个测试文件：`npx vitest run <file> --reporter=dot`",
        "- 跑单个测试文件：`npx vitest run <file> --reporter=dot`；单测框架是 `vitest`",
      ),
    );
    expect(check(await run(root), "测试命令输出")?.level).toBe("ok");
  });

  it("英文项目：检查项名和文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    const doc = join(root, ".sandcastle/PROJECT.md");
    writeFileSync(doc, readFileSync(doc, "utf8").replace("`uv run pytest <file> -q --tb=line`", "`uv run pytest <file>`"));
    const checks = await run(root);
    expect(check(checks, "Test command output")).toMatchObject({ level: "warn", detail: expect.stringContaining("uv run pytest <file>") });
    expect(check(checks, "测试命令输出")).toBeUndefined();
  });
});

describe("diagnose：浏览器 e2e", () => {
  const run = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  it("有网页界面、门槛没跑 e2e：警告，说明接法并指向 config 文档", async () => {
    expect(check(await run(gateWithoutE2e(readyRepo())), "浏览器 e2e")).toMatchObject({
      level: "warn",
      detail: expect.stringMatching(/浏览器 e2e[\s\S]*gate\.script[\s\S]*gate\.services[\s\S]*docs\/config\.zh-CN\.md/),
    });
  });

  it("门槛脚本里有 playwright：通过", async () => {
    expect(check(await run(gateWithoutE2e(readyRepo(), "pnpm exec playwright test")), "浏览器 e2e")?.level).toBe("ok");
  });

  it("门槛接了探测到的 test:e2e 命令：通过", async () => {
    expect(check(await run(readyRepo()), "浏览器 e2e")?.level).toBe("ok");
  });

  it("没有网页界面：没有这一项", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    expect(check(await run(root), "浏览器 e2e")).toBeUndefined();
  });

  it("gate.script 抛错：跳过这一项，不报错", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace(/script: \(\) => ".*",/, 'script: () => {\n      throw new Error("配置读不了");\n    },'));
    expect(check(await run(root), "浏览器 e2e")).toBeUndefined();
  });

  it("gate.script 返回的不是字符串：跳过这一项，不报错", async () => {
    // gate.script 是用户代码，类型上声明回字符串、运行时未必：取不到文本就跳过，和抛错一个口径（#1410）。
    // gate.script is user code: it declares a string return but needn't be one at runtime; no text means skip, same as a throw (#1410).
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace(/script: \(\) => ".*",/, "script: () => undefined,"));
    expect(check(await run(root), "浏览器 e2e")).toBeUndefined();
  });

  it("英文文案：警告说明接法并指向英文 config 文档", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  autoMerge: false,", "  autoMerge: false,\n  browser: { pagePaths: [/\\.tsx$/] },"));
    // 这个夹具是英文项目，检查项名和文案都是英文
    expect(check(await run(root), "Browser e2e")).toMatchObject({
      level: "warn",
      detail: expect.stringMatching(/browser e2e[\s\S]*gate\.script[\s\S]*gate\.services[\s\S]*docs\/config\.md/),
    });
  });
});

describe("e2eGateWarning：项目有页面但门槛没跑浏览器 e2e（#1410）", () => {
  /** 最小项目：门槛脚本由用例给，默认不配 browser.pagePaths。 / A minimal project: the gate script comes from the case, browser.pagePaths unset by default. */
  const proj = (script: () => string, pagePaths: RegExp[] = []) => ({ browser: { pagePaths }, gate: { script } });
  const webUi = { webUi: true, commands: { e2e: "pnpm test:e2e" } };
  const noPages = { webUi: false, commands: { e2e: "pnpm test:e2e" } };
  /** 照 main.ts 启动警告的写法拼出要打的那一行：warn 是 ⚠ 加文案，其余结论没有这一行（main.ts 的接线另有源码用例）。 / The line main.ts's startup warning prints: ⚠ plus the text on warn, nothing otherwise (main.ts's wiring has its own source case). */
  const startupLines = (project: Parameters<typeof e2eGateWarning>[0], facts: Parameters<typeof e2eGateWarning>[1]): string[] => {
    const gate = e2eGateWarning(project, facts);
    return gate.kind === "warn" ? [`⚠ ${gate.text}`] : [];
  };
  const diagnoseIn = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  // 文案跟着终端语言走：前面的用例可能把语言留在了英文。 / The text follows the terminal language, which earlier cases may have left as English.
  beforeEach(() => setTermLanguage("zh", {}));

  it("有网页界面、门槛没跑 e2e：warn；run 启动打的一行（⚠ 加文案）与 doctor「浏览器 e2e」一项的 detail 逐字一致（验收标准 1）", async () => {
    const gate = e2eGateWarning(proj(() => "pnpm install && pnpm test"), webUi);
    expect(gate).toMatchObject({ kind: "warn" });
    expect(gate.kind === "warn" && gate.text).toMatch(/^项目有页面，但门槛没跑浏览器 e2e：改坏页面时拦不住。/);
    const doctorWarn = check(await diagnoseIn(gateWithoutE2e(readyRepo())), "浏览器 e2e");
    expect(doctorWarn?.level).toBe("warn");
    expect(startupLines(proj(() => "pnpm install && pnpm test"), webUi)).toEqual([`⚠ ${doctorWarn?.detail}`]);
  });

  it("只配了 browser.pagePaths、没探测到网页界面：也算有页面，照常警告", () => {
    expect(e2eGateWarning(proj(() => "pnpm test", [/\.tsx$/]), noPages)).toMatchObject({ kind: "warn" });
    expect(e2eGateWarning(proj(() => "pnpm test"), noPages)).toEqual({ kind: "skip" });
  });

  it("门槛跑了 e2e（脚本里有 playwright，或接了探测到的 e2e 命令）：ok，run 启动没有这一行（验收标准 1）", () => {
    for (const script of ["pnpm exec playwright test", "pnpm test && pnpm test:e2e"]) {
      expect(e2eGateWarning(proj(() => script), webUi)).toEqual({ kind: "ok" });
      expect(startupLines(proj(() => script), webUi)).toEqual([]);
    }
  });

  it("没有页面：skip，run 启动没有这一行（验收标准 1）", () => {
    expect(e2eGateWarning(proj(() => "pnpm test"), noPages)).toEqual({ kind: "skip" });
    expect(startupLines(proj(() => "pnpm test"), noPages)).toEqual([]);
  });

  it("gate.script 抛错：skip，不冒成警告也不往外抛，run 启动没有这一行（验收标准 1）", () => {
    const broken = proj(() => {
      throw new Error("配置读不了");
    });
    expect(e2eGateWarning(broken, webUi)).toEqual({ kind: "skip" });
    expect(startupLines(broken, webUi)).toEqual([]);
  });

  it("gate.script 返回的不是字符串（undefined、null、对象、数组、String 对象）：skip，不冒成警告也不往外抛，run 启动没有这一行", () => {
    // 类型上声明回字符串、运行时未必是：取不到文本按跳过，和抛错一个口径。 / A declared string return needn't be one at runtime: no text is a skip, same as a throw.
    for (const bad of [undefined, null, {}, ["pnpm exec playwright test"], new String("pnpm exec playwright test")]) {
      const project = proj(() => bad as unknown as string, [/\.tsx$/]);
      expect(e2eGateWarning(project, webUi)).toEqual({ kind: "skip" });
      expect(startupLines(project, webUi)).toEqual([]);
    }
  });

  it("门槛文本带控制字符、反斜杠、近形字符或超长：按原样匹配——近形的 playwright（西里尔字母）不算跑了 e2e，真的 playwright 夹在超长文本里也算", () => {
    // 门槛文本只拿去匹配、不打印：匹配只认 ASCII 的 playwright，近形字符拼出来的不算跑了 e2e（回 warn，不放行）。
    // The gate text is only matched on, never printed: the match accepts ASCII playwright only, so one spelled with
    // a look-alike character doesn't count as e2e (warn, not a pass).
    const near = `pnpm test && playwr${"і"} test`;
    expect(e2eGateWarning(proj(() => near), webUi)).toMatchObject({ kind: "warn" });
    const weird = "pnpm\tinstall\r\n\u0000\" ' \\" + "x".repeat(200_000);
    expect(e2eGateWarning(proj(() => weird), webUi)).toMatchObject({ kind: "warn" });
    expect(e2eGateWarning(proj(() => `${weird} && pnpm exec playwright test`), webUi)).toEqual({ kind: "ok" });
  });

  it("项目配置读不到（project 为 undefined）：skip", () => {
    expect(e2eGateWarning(undefined, webUi)).toEqual({ kind: "skip" });
  });

  it("英文文案：warn 的文案与 doctor 英文版的 detail 逐字一致，整句不出现中文（验收标准 1）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  autoMerge: false,", "  autoMerge: false,\n  browser: { pagePaths: [/\\.tsx$/] },"));
    // 这个夹具是英文项目：doctor 的检查项名和文案都是英文。
    const doctorWarn = check(await diagnoseIn(root), "Browser e2e");
    expect(doctorWarn?.level).toBe("warn");
    setTermLanguage("en", {});
    try {
      const gate = e2eGateWarning(proj(() => "uv run pytest"), webUi);
      const text = gate.kind === "warn" ? gate.text : "";
      expect(text).toMatch(/^The project has pages but the gate runs no browser e2e: /);
      expect(text).not.toMatch(/[一-鿿]/);
      expect(text).toBe(doctorWarn?.detail);
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("run 启动警告接线（验收标准 1）：main.ts 引 e2eGateWarning，探测结果存进变量、detectProject 只跑一次，warn 时打一行 ⚠ 加文案，排在浏览器验收那条启动警告之后", () => {
    // main.ts 有顶层副作用、不能 import：接线靠源码盯。
    // main.ts has top-level side effects and can't be imported: the wiring is watched through its source.
    const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(src).toContain('import { e2eGateWarning } from "./doctor.ts";');
    expect(src.match(/detectProject\(process\.cwd\(\)\)/g)).toHaveLength(1);
    const setupAt = src.indexOf('console.warn(`⚠ ${browserSetupWarning(manual("config", termLanguage()))}`);');
    expect(setupAt).toBeGreaterThan(0);
    const e2e = src.match(/const (\w+) = e2eGateWarning\(project, (\w+)\);\nif \(\1\.kind === "warn"\) console\.warn\(`⚠ \$\{\1\.text\}`\);/);
    if (e2e === null) throw new Error("main.ts 里没有 e2eGateWarning 的启动警告 / no e2eGateWarning startup warning in main.ts");
    expect(e2e.index).toBeGreaterThan(setupAt);
    // 两条启动警告共用同一次探测：存探测结果的变量声明在浏览器验收那条警告之前。 / Both startup warnings share one detection: the variable holding it is declared before the browser-check warning.
    const detect = `const ${e2e[2]} = detectProject(process.cwd());`;
    const detectAt = src.indexOf(detect);
    expect(detectAt).toBeGreaterThan(0);
    expect(detectAt).toBeLessThan(setupAt);
  });
});

describe("diagnose：合并条件", () => {
  const run = (opts: { merge: string; workflow?: string }) => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  autoMerge: false,", opts.merge));
    if (opts.workflow) {
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      writeFileSync(join(root, ".github/workflows", opts.workflow), "on: push\n");
    }
    return diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) }).then((c) => check(c, "合并条件"));
  };
  const none = '  autoMerge: true,\n  mergeRequires: { checks: "none" },';

  it("自动合并、checks 为 none、有 workflow：警告，提示 gate.script 或改回 all / required", async () => {
    expect(await run({ merge: none, workflow: "ci.yml" })).toMatchObject({
      level: "warn",
      detail: expect.stringContaining("不等 CI"),
      fix: expect.stringMatching(/gate\.script[\s\S]*"all" \/ "required"[\s\S]*docs\/config\.zh-CN\.md/),
    });
  });

  it("有 workflow 但 checks 为 all（默认）：通过，写明门槛 + 所有检查", async () => {
    expect(await run({ merge: "  autoMerge: true,", workflow: "ci.yaml" })).toMatchObject({ level: "ok", detail: "门槛 + PR 上所有检查" });
  });

  it("checks 为 none 但没有 workflow：通过", async () => {
    expect(await run({ merge: none })).toMatchObject({ level: "ok", detail: expect.stringContaining("只看门槛") });
  });

  it("workflows 目录里没有 yml：通过", async () => {
    expect((await run({ merge: none, workflow: "README.md" }))?.level).toBe("ok");
  });

  it("配置加载失败：没有这一项", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "export default {;\n");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "配置")?.level).toBe("fail");
    expect(check(checks, "合并条件")).toBeUndefined();
  });

  it("配置缺 install：fail 点名 install，不带 TypeError 字样（#1283）", async () => {
    const root = readyRepo();
    // 不 import 工具、纯对象字面量也行：语法合法、只缺 install，加载阶段就该报配置错误。
    // No tool import, a plain object literal works: valid syntax with only install missing, a config error at load time.
    writeFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "export default { isolation: { env: () => ({}) } };\n");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    const config = check(checks, "配置");
    expect(config?.level).toBe("fail");
    expect(config?.detail).toContain("install");
    expect(config?.detail).not.toContain("Cannot destructure");
    expect(config?.detail).not.toContain("TypeError");
  });

  it("autoMerge 为 false：通过，即使 checks 为 none 且有 workflow", async () => {
    const c = await run({ merge: '  autoMerge: false,\n  mergeRequires: { checks: "none" },', workflow: "ci.yml" });
    expect(c).toMatchObject({ level: "ok", detail: expect.stringContaining("autoMerge: false") });
  });
});

describe("diagnose：受保护路径", () => {
  const run = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  it("onboard 按探测写了：逐条列出正则，通过", async () => {
    // nodeRepo 有 drizzle 迁移目录、有网页界面（react）：默认补 Playwright 基准截图目录（#157）
    expect(check(await run(readyRepo()), "受保护路径")).toMatchObject({ level: "ok", detail: "/-snapshots\\//、/^drizzle\\//" });
  });

  it("手动配了多条：逐条列出", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace(/  protectedPaths: .*\n/, "  protectedPaths: [/^\\.github\\//, /\\.snap$/],\n"));
    expect(check(await run(root), "受保护路径")).toMatchObject({ level: "ok", detail: "/^\\.github\\//、/\\.snap$/" });
  });

  it("没配：写未配置，通过（英文项目用英文）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    expect(check(await run(root), "Protected paths")).toMatchObject({ level: "ok", detail: "not configured" });
  });

  it("配置加载失败：没有这一项", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "export default {;\n");
    expect(check(await run(root), "受保护路径")).toBeUndefined();
  });
});

describe("diagnose：花费上限", () => {
  const run = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  /** 造一行 usage.jsonl：只写读取要用的字段，at 用本地时间构造，offset 天是相对今天。 */
  const usageLine = (offsetDays: number, input: number) => {
    const now = new Date();
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, 0, 1);
    return JSON.stringify({ at: at.toISOString(), issue: "41", phase: "implement", input, cacheCreation: 0, cacheRead: 0, output: 0 });
  };

  it("配了两个上限：原样带出，今日已用只算本地今天的记录（昨天的不算）", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  appendOnlyFiles: [],\n", "  appendOnlyFiles: [],\n  spendLimit: { ticketTokens: 2_000_000, dayTokens: 5_000_000 },\n"));
    const logs = join(root, ".sandcastle/logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "usage.jsonl"), `${usageLine(0, 1500)}\n${usageLine(-1, 999_000)}\n`);
    expect(check(await run(root), "花费上限")).toMatchObject({ level: "ok", detail: "单个议题 2000.0k；当天 5000.0k；今日已用 1.5k" });
  });

  it("没配：写不限，没有 usage.jsonl 时今日已用 0.0k", async () => {
    expect(check(await run(readyRepo()), "花费上限")).toMatchObject({ level: "ok", detail: "单个议题 不限；当天 不限；今日已用 0.0k" });
  });

  it("没配：写 unlimited（英文项目用英文）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    expect(check(await run(root), "Spend limits")).toMatchObject({ level: "ok", detail: expect.stringContaining("unlimited") });
  });

  it("配置加载失败：没有这一项", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "export default {;\n");
    expect(check(await run(root), "花费上限")).toBeUndefined();
  });
});

describe("diagnose：挂载（S04a，#218）", () => {
  const run = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
  const setPolicy = (root: string, policy: string) => {
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    // onboard 生成的是多行块（S05d4 预填 credentials.allow），按整块替换；块内注释都是 4 空格缩进，不会提前出现 \n  },
    // onboard generates a multi-line block (S05d4 prefills credentials.allow); replace it whole — the comments inside are all indented 4 spaces, so no early \n  },
    writeFileSync(config, readFileSync(config, "utf8").replace(/  runPolicy: \{[\s\S]*?\n  \},/, `  runPolicy: ${policy},`));
  };

  it("路径从仓库根算：prep 挂 origin/main 专用 worktree 和 <根>/.git，default 下带 ⚠ 高风险", async () => {
    const root = readyRepo();
    // #408 起 onboard 默认写 mounts minimal，这里换成不配（default）才测得到 default 下的 ⚠
    // Since #408 onboard defaults to mounts minimal; unset it here so the ⚠ under default stays covered
    setPolicy(root, '{ mode: "enforce" }');
    const prep = check(await run(root), "挂载 prep")!;
    expect(prep.level).toBe("ok");
    // #910 起 prep 显示挂从 origin/main 建的专用 worktree（#844 的实际挂载），不再是仓库根本身，只剩 .git 可写一条 ⚠
    // Since #910 prep displays the dedicated worktree freshly created from origin/main (#844's actual mount), no longer the repo root itself — only the writable .git remains as a ⚠
    expect(prep.detail).toContain(`${join(root, ".sandcastle", "worktrees", "sandcastle-prep-base")} → /home/agent/workspace（读写）`);
    expect(prep.detail).toContain(`${join(root, ".git")} → ${join(root, ".git")}（读写）`);
    expect(prep.detail).not.toContain(".sandcastle/.git");
    expect(prep.detail.match(/⚠/g)).toHaveLength(1);
  });

  it("mounts.mode minimal：议题阶段 .git 只读加可写层，prep 挂专用 worktree 同样收窄，没有 ⚠", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "enforce", mounts: { mode: "minimal" } }');
    writeFileSync(join(root, ".sandcastle/.env"), "X=1\n");
    const checks = await run(root);
    const ticket = check(checks, "挂载 议题（implement / review / revise / fix / re-review / 门槛 / rebase）")!.detail;
    expect(ticket).toContain(`${join(root, ".git")} → ${join(root, ".git")}（只读）`);
    expect(ticket).toContain(`${join(root, ".git/refs/heads/sandcastle")} → ${join(root, ".git/refs/heads/sandcastle")}（读写）`);
    const prep = check(checks, "挂载 prep")!.detail;
    // prep 的 worktree 只含已提交内容，宿主机工作目录里的 .env 不在挂载里，不再出现 /dev/null 盖住
    // prep's worktree holds only committed content; the host checkout's .env isn't mounted, so no /dev/null covering anymore
    expect(prep).toContain(`${join(root, ".sandcastle", "worktrees", "sandcastle-prep-base")} → /home/agent/workspace（读写）`);
    expect(prep).toContain(`${join(root, ".git/worktrees/sandcastle-prep-base")} → ${join(root, ".git/worktrees/sandcastle-prep-base")}（读写）`);
    expect(prep).not.toContain("/dev/null");
    expect(checks.filter((c) => c.name.startsWith("挂载")).some((c) => c.detail.includes("⚠"))).toBe(false);
  });
});

describe("diagnose：运行策略", () => {
  const run = (root: string) => diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  /** 替换 onboard 生成的整个 runPolicy 块（再插一个字段会变成后面那个生效）。 / Replace onboard's whole runPolicy block (inserting a second field would leave the later one in effect). */
  const setPolicy = (root: string, policy: string) => {
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    // 块内注释都是 4 空格缩进，不会提前出现 \n  },（S05d4 起 onboard 预填 credentials.allow 的多行块）
    // The comments inside are all indented 4 spaces, so no early \n  }, (since S05d4 onboard prefills a multi-line block with credentials.allow)
    writeFileSync(config, readFileSync(config, "utf8").replace(/  runPolicy: \{[\s\S]*?\n  \},/, `  runPolicy: ${policy},`));
  };

  it("onboard 默认（S05d4、#408）：模式、idle、mounts、credentials 各一行 ok，gate 一行是「无」", async () => {
    const checks = await run(readyRepo());
    expect(check(checks, "运行策略")).toMatchObject({ level: "ok", detail: "enforce" });
    expect(check(checks, "运行策略 timeouts.idle")).toMatchObject({ level: "ok", detail: "生效值 2400；已实施；enforce" });
    expect(check(checks, "运行策略 credentials.allow")).toMatchObject({ level: "ok", detail: "生效值 gate；已实施；enforce" });
    expect(check(checks, "运行策略 凭据 gate")).toMatchObject({ level: "ok", detail: "无" });
    // #312 起 onboard 还预填 credentials.deny / Since #312 onboard also prefills credentials.deny
    expect(check(checks, "运行策略 credentials.deny")).toMatchObject({ level: "ok", detail: "生效值 review,re-review；已实施；enforce" });
    // #408 起 onboard 默认写 mounts minimal（readyRepo 有 compose 服务，网络留 default、按未配不列） / Since #408 onboard defaults to mounts minimal (readyRepo has compose services, the network stays default, counted as unset and not listed)
    expect(check(checks, "运行策略 mounts.mode")).toMatchObject({ level: "ok", detail: "生效值 minimal；已实施；enforce" });
    expect(checks.filter((c) => c.name.startsWith("运行策略"))).toHaveLength(15);
  });

  it("compat + credentials.allow（S05d2）：默认 Podman 上已实施", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "compat", credentials: { allow: { review: [] } } }');
    const checks = await run(root);
    expect(check(checks, "运行策略")).toMatchObject({ level: "ok", detail: "compat" });
    expect(check(checks, "运行策略 credentials.allow")).toMatchObject({ level: "ok", detail: "生效值 review；已实施；compat", fix: undefined });
  });

  // readyRepo 的 .sandcastle/.env 有 GH_TOKEN、CLAUDE_CODE_OAUTH_TOKEN，全集再加 Claude 两键（去重）：
  // .env 各键 ∪ CLAUDE_CREDENTIALS ∪ forge.tokenEnv，排除通知 webhook 键（SANDPIPE_NOTIFY_WEBHOOK）。
  const UNIVERSE = "ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,GH_TOKEN";

  it("凭据行（S05d3）：不配清单时每个阶段都是全集，键名逗号分隔、排序、不含值", async () => {
    // onboard 默认预填 gate 空清单（S05d4），这里替换成不带清单的，才测得到「不配」
    // onboard prefills an empty gate list by default (S05d4); replace it with no list to test the "unconfigured" case
    const root = readyRepo();
    setPolicy(root, '{ mode: "enforce" }');
    const checks = await run(root);
    for (const phase of ["prep", "implement", "verify", "review", "revise", "fix", "rebase", "re-review", "accept", "gate"]) {
      expect(check(checks, `运行策略 凭据 ${phase}`)).toMatchObject({ level: "ok", detail: UNIVERSE });
    }
    expect(checks.some((c) => c.name.startsWith("运行策略 凭据") && c.detail.includes("SANDPIPE_NOTIFY_WEBHOOK"))).toBe(false);
  });

  it("凭据行（S05d3）：写了的阶段只拿列出的键、空数组是无，没写的阶段是全集", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "compat", credentials: { allow: { gate: ["GH_TOKEN"], prep: [] } } }');
    const checks = await run(root);
    expect(check(checks, "运行策略 凭据 prep")).toMatchObject({ level: "ok", detail: "无" });
    expect(check(checks, "运行策略 凭据 gate")).toMatchObject({ level: "ok", detail: "GH_TOKEN" });
    expect(check(checks, "运行策略 凭据 implement")).toMatchObject({ level: "ok", detail: UNIVERSE });
  });

  it("凭据行（S05d3）只列键名：.env 里的值不出现在任何检查的 name / detail / fix", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\nGLM_API_KEY=sk-leak-123\n");
    const checks = await run(root);
    expect(check(checks, "运行策略 凭据 implement")!.detail).toContain("GLM_API_KEY");
    expect(checks.some((c) => `${c.name}${c.detail}${c.fix ?? ""}`.includes("sk-leak-123"))).toBe(false);
  });

  it("enforce + 自定义 sandbox + credentials.allow：未验证即 fail，带删项或改 compat 的修复步骤", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "enforce", credentials: { allow: { review: [] } } }');
    withConfig(root, 'sandbox: () => ({}) as never');
    expect(check(await run(root), "运行策略 credentials.allow")).toMatchObject({
      level: "fail",
      detail: "生效值 review；未验证；enforce",
      fix: '删掉 credentials.allow，或把 runPolicy.mode 改成 "compat"',
    });
  });

  it("enforce + network.mode internal（S04b）：默认 Podman 上已实施，不拦", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "enforce", network: { mode: "internal" } }');
    const checks = await run(root);
    expect(check(checks, "运行策略 network.mode")).toMatchObject({ level: "ok", detail: "生效值 internal；已实施；enforce" });
    expect(check(checks, "网络（所有阶段）")!.detail).toMatch(/^internal 网络，只能经出口代理访问白名单的 HTTPS（\d+ 项：\.anthropic\.com、/);
  });

  it("不配 network：访问清单的网络一行带 ⚠", async () => {
    expect(check(await run(readyRepo()), "网络（所有阶段）")!.detail).toMatch(/^⚠ 不限：/);
  });

  // #413 决定 B：网络 default、配置还在用 toContainerHost 连宿主机服务、也没声明 isolation.services 时，
  // 网络一行的 fix 给出和 onboard 摘要一样的下一步；level 仍 ok（只报告）。
  // #413 decision B: with the network default, the config still reaching host services through toContainerHost and
  // no isolation.services declared, the network row's fix carries the same next step as onboard's summary; the level stays ok (report only).
  it("网络 default + toContainerHost + 没配 services：网络一行的 fix 给改 internal 的下一步，终端也打得出来", async () => {
    const checks = await run(readyRepo());
    const net = check(checks, "网络（所有阶段）")!;
    expect(net.level).toBe("ok");
    expect(net.fix).toContain("isolation.services");
    // readyRepo 的 .env 有 postgres 连接串 / readyRepo's .env has a postgres connection string
    expect(net.fix).toContain('postgres: { mode: "perTicket", envKey: "DATABASE_URL" }');
    expect(net.fix).toContain('{ mode: "internal" }');
    expect(formatChecks(checks)).toContain("→ 想收紧网络");
  });

  it("声明了 isolation.services：网络一行不再给这段提示", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  isolation: {", "  isolation: {\n    services: { postgres: {} },"));
    expect(check(await run(root), "网络（所有阶段）")!.fix).toBeUndefined();
  });

  it("网络已是 internal：不给这段提示", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "enforce", network: { mode: "internal" } }');
    expect(check(await run(root), "网络（所有阶段）")!.fix).toBeUndefined();
  });

  it("配置里没用 toContainerHost：不给这段提示", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace(/toContainerHost/g, "containerHostSwap"));
    expect(check(await run(root), "网络（所有阶段）")!.fix).toBeUndefined();
  });

  it("网络一行提示的英文文案（英文项目）", async () => {
    const root = nodeRepo();
    writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/app\n");
    installFiles(root, detectProject(root), "en");
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    const fix = check(await run(root), "Network (all stages)")!.fix!;
    expect(fix).toContain("isolation.services");
    expect(fix).toContain('change the network line to { mode: "internal" }');
  });

  it("声明了 isolation.services：每项列一行测试服务，写明镜像、每个议题能碰到的范围和注入的变量（验收 C1）", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  isolation: {", "  isolation: {\n    services: { postgres: {}, redis: { mode: \"perTicket\" } },"));
    const checks = await run(root);
    expect(check(checks, "测试服务 postgres")).toMatchObject({ level: "ok" });
    expect(check(checks, "测试服务 postgres")!.detail).toBe("docker.io/library/postgres:17-alpine；共享实例，每个议题一个同名库和角色，其他角色（含 PUBLIC）连不上该库；注入 DATABASE_URL；run 启动时创建");
    expect(check(checks, "测试服务 redis")!.detail).toBe("docker.io/library/redis:7-alpine；每个议题一个独立实例；注入 REDIS_URL, REDIS_PREFIX；run 启动时创建");
  });

  it("没声明 isolation.services：不列测试服务", async () => {
    expect((await run(readyRepo())).some((c) => c.name.startsWith("测试服务"))).toBe(false);
  });

  it("enforce + 资源限额（S02）：默认 Podman 上已实施，不拦", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "enforce", resources: { cpus: 2, memoryMb: 4096, pids: 1024 } }');
    const checks = await run(root);
    expect(check(checks, "运行策略 resources.memoryMb")).toMatchObject({ level: "ok", detail: "生效值 4096；已实施；enforce" });
    expect(check(checks, "运行策略 resources.pids")).toMatchObject({ level: "ok", detail: "生效值 1024；已实施；enforce" });
    expect(check(checks, "运行策略 resources.cpus")).toMatchObject({ level: "ok" });
  });

  it("自定义 sandbox：配了的项算未验证", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "compat", resources: { memoryMb: 2048 } }');
    withConfig(root, 'sandbox: () => ({}) as never');
    expect(check(await run(root), "运行策略 resources.memoryMb")).toMatchObject({ level: "warn", detail: expect.stringContaining("未验证") });
  });

  // #510：带 ecs 标记的沙箱（ecsSandbox 挂的形状，不 import AWS SDK）下，doctor 的运行策略行按 ECS 规则判。
  // #510: with a sandbox carrying the ecs marker (the shape ecsSandbox attaches; no AWS SDK import), doctor's run-policy rows follow the ECS rules.
  it("ECS 沙箱（#510）：cpus / memoryMb 与换算出的 Fargate 组合一致 ok、不一致 fail；stageS / commandS ok（#515）；pids 不支持；没配服务没有 isolation.services 行", async () => {
    const root = readyRepo();
    setPolicy(root, '{ mode: "enforce", resources: { cpus: 2, memoryMb: 2048, pids: 512 }, timeouts: { commandS: 600, stageS: 3600 } }');
    // 2048 单位 / 4096 MiB 正是 fargateSize(2, 2048) 的组合（2048 档内存最小 4096，#510 打回）：两项都 ok。
    // 2048 units / 4096 MiB is exactly fargateSize(2, 2048)'s combination (the 2048 tier starts at 4096, #510 re-review): both items ok.
    withConfig(root, 'sandbox: Object.assign(() => ({}) as never, { ecs: { stack: "sandpipe-ecs-sandbox", cpuUnits: 2048, memoryMiB: 4096 } })');
    const checks = await run(root);
    expect(check(checks, "运行策略 resources.cpus")).toMatchObject({ level: "ok", detail: "生效值 2；已实施；enforce" });
    expect(check(checks, "运行策略 resources.memoryMb")).toMatchObject({ level: "ok", detail: "生效值 2048；已实施；enforce" });
    expect(check(checks, "运行策略 resources.pids")).toMatchObject({ level: "fail", detail: "生效值 512；不支持；enforce" });
    expect(check(checks, "运行策略 timeouts.stageS")).toMatchObject({ level: "ok", detail: "生效值 3600；已实施；enforce" });
    expect(check(checks, "运行策略 timeouts.commandS")).toMatchObject({ level: "ok", detail: "生效值 600；已实施；enforce" });
    // ECS 下声明了服务会有这一行（#544 起算已实施）；本用例没配服务，所以没有。
    // Declaring services under ECS yields the row (implemented since #544); this case declares none, so it's absent.
    expect(checks.some((c) => c.name === "运行策略 isolation.services")).toBe(false);
    // 任务定义比配置的组合小（fargateSize(2, 2048) = 2048 / 4096，定义是 1024 / 2048）：两项都 fail。
    // The definition is smaller than the config's combination (fargateSize(2, 2048) = 2048 / 4096; the definition is 1024 / 2048): both items fail.
    const other = readyRepo();
    setPolicy(other, '{ mode: "enforce", resources: { cpus: 2, memoryMb: 2048 }, timeouts: { stageS: 3600 } }');
    withConfig(other, 'sandbox: Object.assign(() => ({}) as never, { ecs: { stack: "sandpipe-ecs-sandbox", cpuUnits: 1024, memoryMiB: 2048 } })');
    const smaller = await run(other);
    expect(check(smaller, "运行策略 resources.cpus")).toMatchObject({ level: "fail", detail: "生效值 2；不支持；enforce" });
    expect(check(smaller, "运行策略 resources.memoryMb")).toMatchObject({ level: "fail", detail: "生效值 2048；不支持；enforce" });
  });

  it("配置加载失败：没有这一节", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "export default {;\n");
    const checks = await run(root);
    expect(checks.filter((c) => c.name.startsWith("运行策略"))).toHaveLength(0);
  });

  it("compat + credentials.allow（英文项目用英文）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    setPolicy(root, '{ mode: "compat", credentials: { allow: { review: [] } } }');
    const checks = await run(root);
    expect(check(checks, "Run policy")).toMatchObject({ level: "ok", detail: "compat" });
    expect(check(checks, "Run policy credentials.allow")).toMatchObject({
      level: "ok",
      detail: "effective value review; implemented; compat",
    });
  });

  it("凭据行（S05d3，英文项目用英文）：行名和空清单的 none", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    setPolicy(root, '{ mode: "compat", credentials: { allow: { review: [] } } }');
    const checks = await run(root);
    // pythonRepo 不写 .sandcastle/.env：全集是 Claude 两键加 forge 的 GH_TOKEN
    expect(check(checks, "Run policy credentials gate")).toMatchObject({ level: "ok", detail: UNIVERSE });
    expect(check(checks, "Run policy credentials review")).toMatchObject({ level: "ok", detail: "none" });
  });
});

// #511：配了带 ecs 标记的沙箱（ecsSandbox 挂的形状）时 doctor 的「ECS 沙箱」一组：栈、权限、配额、本机容器工具，
// 都走宿主机的 aws CLI（按 #499 的决定不加 SDK 依赖）。aws 用不了时整组只出一行 fail。
// #511: the "ECS sandbox" group doctor runs when the sandbox carries the ecs marker (the shape ecsSandbox attaches):
// stack, permissions, quota and the local container tooling, all via the host's aws CLI (no SDK dependency, per the
// decision on #499). When aws itself is unusable the group emits a single fail row.
describe("diagnose：ECS 沙箱", () => {
  /** describe-stacks --output json 的完整回显（Outputs 四个键都在）。 / A complete describe-stacks --output json answer (all four output keys present). */
  const STACK = JSON.stringify({
    Stacks: [
      {
        Outputs: [
          { OutputKey: "ClusterArn", OutputValue: "arn:aws:ecs:ap-southeast-2:1:cluster/sandbox" },
          { OutputKey: "TaskSecurityGroupId", OutputValue: "sg-1" },
          { OutputKey: "SubnetIds", OutputValue: "subnet-a,subnet-b" },
          { OutputKey: "ControllerPolicyArn", OutputValue: "arn:aws:iam::1:policy/sandpipe-controller" },
        ],
      },
    ],
  });
  /** 有权限时 DescribeTasks 对假任务的回显（任务不存在，返回 failures、命令本身成功）。 / DescribeTasks's answer for the fake task when allowed (nonexistent task → failures, the command itself succeeds). */
  const TASKS = JSON.stringify({ failures: [{ arn: "arn:aws:ecs:ap-southeast-2:1:task/sandbox/00000000000000000000000000000000", reason: "MISSING" }] });
  /** 权限探针该用的假任务 ARN：ClusterArn 的 :cluster/ 换 :task/ 再接 32 个 0（ControllerPolicy 限定 task/<集群>/*，别的 ARN 会误报 AccessDenied）。 / The fake task ARN the permission probe should use: the ClusterArn's :cluster/ becomes :task/ plus 32 zeros (the ControllerPolicy scopes task/<cluster>/*; any other ARN would falsely read as AccessDenied). */
  const FAKE_TASK = "arn:aws:ecs:ap-southeast-2:1:task/sandbox/00000000000000000000000000000000";

  /**
   * 按子命令注入 aws 结果（键是 "cloudformation describe-stacks" 这样的前两个词，--version 恒可用）、podman / docker
   * --version 用 container（默认 podman 可用），其余转给原 runner；awsCalls 记下每次 aws 调用的参数，没注入的子命令
   * 返回失败，避免落到 trySh 真跑。
   * Injects aws results per subcommand (the key is the first two words, e.g. "cloudformation describe-stacks"; --version
   * always works), answers podman / docker --version with container (podman works by default) and delegates the rest to the
   * original runner; awsCalls records every aws call's args, and an uninjected subcommand fails rather than falling through to a real trySh.
   */
  const ecsRunner = (aws: Record<string, TryResult>, container: TryResult = { ok: true, out: "podman version 5.0.0\n" }) => {
    const awsCalls: string[][] = [];
    const run: Runner = (cmd, args) => {
      if (cmd === "aws") {
        awsCalls.push(args);
        if (args[0] === "--version") return { ok: true, out: "aws-cli/2.17.0 Python/3.12" };
        return aws[`${args[0]} ${args[1] ?? ""}`] ?? { ok: false, out: `没料到的 aws ${args.join(" ")}` };
      }
      if ((cmd === "podman" || cmd === "docker") && args[0] === "--version") return container;
      return runner({ image: true })(cmd, args);
    };
    return { run, awsCalls };
  };

  /** 给配置挂上带 ecs 标记的沙箱工厂（不真调 ecsSandbox，形状同 #510 的用例）。 / Attaches a sandbox factory carrying the ecs marker (ecsSandbox isn't really called; the shape matches #510's case). */
  const withEcs = (root: string, ecs = '{ stack: "s", region: "ap-southeast-2", cpuUnits: 2048, memoryMiB: 4096 }') =>
    withConfig(root, `sandbox: Object.assign(() => ({}) as never, { ecs: ${ecs} })`);

  it("栈缺失：fail，fix 指向部署文档；解析不了 Outputs 也 fail", async () => {
    const root = readyRepo();
    withEcs(root);
    const { run } = ecsRunner({ "cloudformation describe-stacks": { ok: false, out: "Stack [s] does not exist\nmore" } });
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "ECS 沙箱 栈")).toMatchObject({
      level: "fail",
      detail: expect.stringContaining("不存在"),
      fix: expect.stringContaining("ECS sandbox (deployment)"),
    });
    // 没拿到 ClusterArn，权限探针不跑 / No ClusterArn, so the permission probe doesn't run
    expect(check(checks, "ECS 沙箱 权限")).toBeUndefined();
    // describe-stacks 成功但输出不是合法 JSON：也 fail
    // describe-stacks succeeds but the output isn't valid JSON: fail too
    const other = readyRepo();
    withEcs(other);
    const broken = ecsRunner({ "cloudformation describe-stacks": { ok: true, out: "<Output>" } });
    const again = await diagnose({ cwd: other, env: {}, run: broken.run, forge: fakeGh(allLabels, []) });
    expect(check(again, "ECS 沙箱 栈")).toMatchObject({ level: "fail", detail: expect.stringContaining("解析不了") });
  });

  it("Outputs 缺键：fail，detail 列出缺的键名", async () => {
    const root = readyRepo();
    withEcs(root);
    const out = JSON.stringify({ Stacks: [{ Outputs: [{ OutputKey: "ClusterArn", OutputValue: "arn:aws:ecs:ap-southeast-2:1:cluster/sandbox" }] }] });
    const { run } = ecsRunner({ "cloudformation describe-stacks": { ok: true, out } });
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    const c = check(checks, "ECS 沙箱 栈");
    expect(c).toMatchObject({ level: "fail", fix: expect.stringContaining("ECS sandbox (deployment)") });
    expect(c?.detail).toContain("TaskSecurityGroupId");
    expect(c?.detail).toContain("SubnetIds");
  });

  it("DescribeTasks 被拒：fail，fix 写挂 ControllerPolicyArn 的策略", async () => {
    const root = readyRepo();
    withEcs(root);
    const { run } = ecsRunner({
      "cloudformation describe-stacks": { ok: true, out: STACK },
      "ecs describe-tasks": { ok: false, out: "An error occurred (AccessDeniedException) when calling the DescribeTasks operation: User is not authorized to perform: ecs:DescribeTasks" },
    });
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "ECS 沙箱 权限")).toMatchObject({
      level: "fail",
      fix: expect.stringContaining("ControllerPolicyArn"),
    });
  });

  it("配额不够（2 vCPU、maxParallel 2、cpu 2048 要 4）：fail，fix 给申请命令和 --desired-value 4", async () => {
    const root = readyRepo();
    // onboard 生成的配置自带 maxParallel: 1（后写的会覆盖插进去的），改成 2 才凑出「配额 2、要 4」的场景
    // The onboarded config carries maxParallel: 1 (later keys override inserted ones); change it to 2 to build the "quota 2, needed 4" scenario
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("maxParallel: 1,", "maxParallel: 2,"));
    withEcs(root);
    const { run } = ecsRunner({
      "cloudformation describe-stacks": { ok: true, out: STACK },
      "ecs describe-tasks": { ok: true, out: TASKS },
      "service-quotas get-service-quota": { ok: true, out: "2.0\n" },
    });
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    const c = check(checks, "ECS 沙箱 配额");
    expect(c).toMatchObject({ level: "fail", detail: expect.stringContaining("4 vCPU") });
    expect(c?.fix).toContain("request-service-quota-increase");
    expect(c?.fix).toContain("--desired-value 4");
  });

  it("配额 AccessDenied：warn，detail 点名 servicequotas:GetServiceQuota，fix 指向用最新模板更新栈", async () => {
    const root = readyRepo();
    withEcs(root);
    const { run } = ecsRunner({
      "cloudformation describe-stacks": { ok: true, out: STACK },
      "ecs describe-tasks": { ok: true, out: TASKS },
      "service-quotas get-service-quota": { ok: false, out: "An error occurred (AccessDeniedException) when calling the GetServiceQuota operation" },
    });
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    // 仍是 warn、不升级成 fail（配额查不了只警告）/ Still warn, not promoted to fail (an unreadable quota only warns)
    expect(check(checks, "ECS 沙箱 配额")).toMatchObject({
      level: "warn",
      detail: expect.stringContaining("servicequotas:GetServiceQuota"),
      fix: expect.stringContaining("更新栈"),
    });
  });

  it("配额查不了（非 AccessDenied）：warn 保留通用文案；任务定义没有 CPU 值也算不出需要值，warn 且不查", async () => {
    const root = readyRepo();
    withEcs(root);
    const { run } = ecsRunner({
      "cloudformation describe-stacks": { ok: true, out: STACK },
      "ecs describe-tasks": { ok: true, out: TASKS },
      "service-quotas get-service-quota": { ok: false, out: "Could not connect to the endpoint URL: https://servicequotas.ap-southeast-2.amazonaws.com/\nmore" },
    });
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "ECS 沙箱 配额")).toMatchObject({ level: "warn", detail: expect.stringContaining("查不了") });
    // cpuUnits 缺了：直接 warn，一次 service-quotas 都不调；region 不配时命令也不带 --region
    // cpuUnits missing: warn right away without a single service-quotas call; with no region configured the commands carry no --region either
    const other = readyRepo();
    withEcs(other, '{ stack: "s" }');
    const noCpu = ecsRunner({ "cloudformation describe-stacks": { ok: true, out: STACK }, "ecs describe-tasks": { ok: true, out: TASKS } });
    const again = await diagnose({ cwd: other, env: {}, run: noCpu.run, forge: fakeGh(allLabels, []) });
    expect(check(again, "ECS 沙箱 配额")).toMatchObject({ level: "warn", detail: expect.stringContaining("算不出") });
    expect(noCpu.awsCalls.some((a) => a[0] === "service-quotas")).toBe(false);
    for (const args of noCpu.awsCalls) expect(args).not.toContain("--region");
  });

  it("podman、docker 都没有：fail", async () => {
    const root = readyRepo();
    withEcs(root);
    const { run } = ecsRunner(
      { "cloudformation describe-stacks": { ok: true, out: STACK }, "ecs describe-tasks": { ok: true, out: TASKS }, "service-quotas get-service-quota": { ok: true, out: "6.0\n" } },
      { ok: false, out: "command not found: docker" },
    );
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "ECS 沙箱 容器工具")).toMatchObject({ level: "fail", fix: expect.stringContaining("podman") });
  });

  it("全部正常：整组 ok，aws 命令带 region、权限探针用派生的假任务 ARN", async () => {
    const root = readyRepo();
    withEcs(root);
    const { run, awsCalls } = ecsRunner({
      "cloudformation describe-stacks": { ok: true, out: STACK },
      "ecs describe-tasks": { ok: true, out: TASKS },
      "service-quotas get-service-quota": { ok: true, out: "6.0\n" },
    });
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(checks.filter((c) => c.name.startsWith("ECS 沙箱")).map((c) => [c.name, c.level])).toEqual([
      ["ECS 沙箱 栈", "ok"],
      ["ECS 沙箱 权限", "ok"],
      ["ECS 沙箱 配额", "ok"],
      ["ECS 沙箱 容器工具", "ok"],
    ]);
    // 除 --version 外每条 aws 命令都带配了的 region / Every aws command but --version carries the configured region
    for (const args of awsCalls.filter((a) => a[0] !== "--version")) expect(args).toContain("ap-southeast-2");
    const describeTasks = awsCalls.find((a) => a[0] === "ecs")!;
    expect(describeTasks).toContain(FAKE_TASK);
    expect(describeTasks).toContain("arn:aws:ecs:ap-southeast-2:1:cluster/sandbox");
  });

  it("aws 用不了：整组只出一行 fail，修法同产物 S3 镜像", async () => {
    const root = readyRepo();
    withEcs(root);
    const run: Runner = (cmd, args) => (cmd === "aws" ? { ok: false, out: "command not found: aws\nmore" } : runner({ image: true })(cmd, args));
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(checks.filter((c) => c.name.startsWith("ECS 沙箱"))).toEqual([
      { name: "ECS 沙箱", level: "fail", detail: "aws 用不了：command not found: aws", fix: "装 AWS CLI（aws）并配好它的凭据" },
    ]);
  });

  it("没配 ECS：没有这组行，一次 aws 都不跑", async () => {
    const root = readyRepo();
    const { run, awsCalls } = ecsRunner({});
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(checks.some((c) => c.name.startsWith("ECS 沙箱"))).toBe(false);
    expect(awsCalls).toEqual([]);
  });

  it("英文文案：行名和文案都是英文（aws 用不了）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    withEcs(root);
    const run: Runner = (cmd, args) => (cmd === "aws" ? { ok: false, out: "command not found: aws" } : runner({ image: true })(cmd, args));
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "ECS sandbox")).toMatchObject({ level: "fail", detail: "aws isn't usable: command not found: aws" });
  });
});

describe("diagnose：凭据读取路径", () => {
  const run = (root: string, remoteUrl?: string | null) =>
    diagnose({ cwd: root, env: {}, run: runner({ image: true, remoteUrl }), forge: fakeGh(allLabels, []) });

  it("agentApp 私钥放在仓库里：warn，fix 写挪出仓库并清 git 历史", async () => {
    const root = readyRepo();
    withConfig(root, `agentApp: ${JSON.stringify(agentApp(root))}`);
    // 配了 agentApp 才有私钥可查；签 token 的接口换成假的，不连网
    const checks = await diagnose({
      cwd: root,
      env: {},
      run: runner({ image: true }),
      forge: fakeGh(allLabels, []),
      agentFetch: mintFetch(),
    });
    expect(check(checks, "凭据读取路径 私钥")).toMatchObject({
      level: "warn",
      detail: expect.stringContaining("仓库目录"),
      fix: expect.stringContaining("仓库外"),
    });
    expect(check(checks, "凭据读取路径 remote URL")).toMatchObject({ level: "ok" });
  });

  it("agentApp 私钥在仓库外：ok", async () => {
    const root = readyRepo();
    withConfig(root, `agentApp: ${JSON.stringify(agentApp(root, "sandcastle-agent[bot]", mkdtempSync(join(tmpdir(), "keys-"))))}`);
    const checks = await diagnose({
      cwd: root,
      env: {},
      run: runner({ image: true }),
      forge: fakeGh(allLabels, []),
      agentFetch: mintFetch(),
    });
    expect(check(checks, "凭据读取路径 私钥")).toMatchObject({ level: "ok", detail: expect.stringContaining("仓库目录外") });
  });

  it("私钥在仓库里名字以 .. 开头的目录（..keys/）：仍算仓库内，warn", async () => {
    const root = readyRepo();
    mkdirSync(join(root, "..keys"));
    withConfig(root, `agentApp: ${JSON.stringify(agentApp(root, "sandcastle-agent[bot]", join(root, "..keys")))}`);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), agentFetch: mintFetch() });
    expect(check(checks, "凭据读取路径 私钥")).toMatchObject({ level: "warn" });
  });

  it("remote URL 带用户信息 / token（两种写法）：warn，detail 和 fix 不回显 token 原值", async () => {
    const root = readyRepo();
    const withUser = await run(root, "https://ghp_secr3t@github.com/acme/shop.git");
    expect(check(withUser, "凭据读取路径 remote URL")).toMatchObject({
      level: "warn",
      detail: expect.stringContaining("带凭据"),
      fix: expect.stringContaining("不带凭据"),
    });
    expect(check(withUser, "凭据读取路径 remote URL")?.detail).not.toContain("ghp_secr3t");
    expect(check(withUser, "凭据读取路径 remote URL")?.fix).not.toContain("ghp_secr3t");
    // https://<x>:<y>@… 的写法同样算
    const withPair = await run(root, "https://bot:s3cr3t@github.com/acme/shop.git");
    expect(check(withPair, "凭据读取路径 remote URL")).toMatchObject({ level: "warn" });
    expect(check(withPair, "凭据读取路径 remote URL")?.detail).not.toContain("s3cr3t");
    // http:// 和大写协议名同样算 / http:// and an upper-case scheme count too
    expect(check(await run(root, "http://bot:s3cr3t@git.example.com/acme/shop.git"), "凭据读取路径 remote URL")).toMatchObject({ level: "warn" });
    expect(check(await run(root, "HTTPS://ghp_secr3t@github.com/acme/shop.git"), "凭据读取路径 remote URL")).toMatchObject({ level: "warn" });
  });

  it("正常配置（没配 agentApp、URL 干净）：两条都 ok", async () => {
    const checks = await run(readyRepo());
    expect(check(checks, "凭据读取路径 私钥")).toMatchObject({ level: "ok", detail: expect.stringContaining("没配 agentApp") });
    expect(check(checks, "凭据读取路径 remote URL")).toMatchObject({ level: "ok", detail: expect.stringContaining("没有凭据") });
  });

  it("get-url 失败（没有该 remote）：不报 remote URL 那一条，私钥那一条还在", async () => {
    const checks = await run(readyRepo(), null);
    expect(check(checks, "凭据读取路径 remote URL")).toBeUndefined();
    expect(check(checks, "凭据读取路径 私钥")).toMatchObject({ level: "ok" });
  });

  it("配置加载失败：没有这一节", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "export default {;\n");
    expect((await run(root)).filter((c) => c.name.startsWith("凭据读取路径"))).toHaveLength(0);
  });

  it("带凭据的 URL（英文项目用英文）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    const checks = await run(root, "https://ghp_secr3t@github.com/acme/shop.git");
    expect(check(checks, "Credential read paths remote URL")).toMatchObject({
      level: "warn",
      detail: expect.stringContaining("credentials"),
      fix: expect.stringContaining("credential helper"),
    });
    expect(check(checks, "Credential read paths private key")).toMatchObject({ level: "ok" });
  });
});

describe("diagnose：门槛依赖的服务", () => {
  const run = async (services: string | null, down: number[] = []) => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    if (services !== null) writeFileSync(config, readFileSync(config, "utf8").replace("  gate: {", `  gate: {\n    services: ${services},`));
    const probed: string[] = [];
    const checks = await diagnose({
      cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []),
      probe: async (host, port) => (probed.push(`${host}:${port}`), down.includes(port) ? "connect ECONNREFUSED" : null),
    });
    return { checks, probed };
  };
  const two = '[{ name: "postgres", host: "localhost", port: 5432 }, { name: "redis", host: "127.0.0.1", port: 6379 }]';

  it("每个服务一行：连上 ok，连不上 fail 并附修复提示", async () => {
    const { checks, probed } = await run(two, [6379]);
    expect(probed).toEqual(["localhost:5432", "127.0.0.1:6379"]);
    expect(check(checks, "门槛服务 postgres")).toMatchObject({ level: "ok", detail: "localhost:5432" });
    expect(check(checks, "门槛服务 redis")).toMatchObject({
      level: "fail",
      detail: expect.stringMatching(/127\.0\.0\.1:6379[\s\S]*ECONNREFUSED/),
      fix: expect.stringContaining("先把服务起来"),
    });
  });

  it("没声明 gate.services：不探测，也没有这类检查项", async () => {
    const { checks, probed } = await run(null);
    expect(probed).toEqual([]);
    expect(checks.filter((c) => c.name.startsWith("门槛服务"))).toEqual([]);
  });
});

describe("diagnose：磁盘", () => {
  const GB = 1024 ** 3;
  /** 按路径返回剩余字节的假 statfs（bsize 固定 4096）；路径不在表里抛 ENOENT（量不到）。 */
  const statfsWith = (free: Record<string, number>) =>
    (path: string): { bavail: number; bsize: number } => {
      const v = free[path];
      if (v === undefined) throw new Error(`ENOENT: no such file or directory, statfs '${path}'`);
      return { bavail: v / 4096, bsize: 4096 };
    };
  const run = (root: string, statfs: ReturnType<typeof statfsWith>, override?: Runner) =>
    diagnose({ cwd: root, env: {}, run: override ?? runner({ image: true }), forge: fakeGh(allLabels, []), statfs });

  it("工作目录和容器存储各一行：够 ok，detail 写剩余 GB", async () => {
    const root = readyRepo();
    const checks = await run(root, statfsWith({ [root]: 42 * GB, [STORE_PATH]: 6 * GB }));
    expect(check(checks, "磁盘（工作目录）")).toMatchObject({ level: "ok", detail: "剩余 42.0 GB" });
    expect(check(checks, "磁盘（容器存储）")).toMatchObject({ level: "ok", detail: "剩余 6.0 GB" });
  });

  it("低于阈值：fail，detail 写剩余和阈值，fix 给清理命令", async () => {
    const root = readyRepo();
    const checks = await run(root, statfsWith({ [root]: 3.2 * GB, [STORE_PATH]: 6 * GB }));
    const c = check(checks, "磁盘（工作目录）");
    expect(c).toMatchObject({ level: "fail", detail: "剩余 3.2 GB，少于阈值 5 GB" });
    expect(c?.fix).toContain("podman image prune");
    expect(c?.fix).toContain("podman system prune");
    expect(c?.fix).toContain("git worktree prune");
    expect(check(checks, "磁盘（容器存储）")).toMatchObject({ level: "ok" });
  });

  it("量不到（statfs 抛错）：warn，detail 带错误那一句，容器存储的 fix 提示 macOS 的 podman machine", async () => {
    const root = readyRepo();
    const checks = await run(root, statfsWith({ [root]: 6 * GB }));
    const c = check(checks, "磁盘（容器存储）");
    expect(c).toMatchObject({ level: "warn", detail: expect.stringContaining("ENOENT") });
    expect(c?.fix).toContain("podman machine");
  });

  it("取不到 GraphRoot（podman info 失败）：容器存储 warn，工作目录照查", async () => {
    const root = readyRepo();
    const noStore: Runner = (cmd, args) =>
      cmd === "podman" && args.includes("{{.Store.GraphRoot}}") ? { ok: false, out: "Cannot connect to Podman" } : runner({ image: true })(cmd, args);
    const checks = await run(root, statfsWith({ [root]: 6 * GB }), noStore);
    expect(check(checks, "磁盘（容器存储）")).toMatchObject({ level: "warn", detail: expect.stringContaining("podman info") });
    expect(check(checks, "磁盘（工作目录）")).toMatchObject({ level: "ok" });
  });

  it("配置里自定义了 sandbox：不查容器存储，工作目录照查", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("export default defineProject({", "export default defineProject({\n  sandbox: () => ({}) as never,"));
    const checks = await run(root, statfsWith({ [root]: 6 * GB }));
    expect(check(checks, "磁盘（工作目录）")).toMatchObject({ level: "ok" });
    expect(check(checks, "磁盘（容器存储）")).toBeUndefined();
  });

  it("preflight.minFreeGb 配了阈值：按配置判", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("export default defineProject({", "export default defineProject({\n  preflight: { minFreeGb: 2 },"));
    const checks = await run(root, statfsWith({ [root]: 3 * GB, [STORE_PATH]: 3 * GB }));
    expect(check(checks, "磁盘（工作目录）")).toMatchObject({ level: "ok", detail: "剩余 3.0 GB" });
    expect(check(checks, "磁盘（容器存储）")).toMatchObject({ level: "ok" });
  });

  it("没给 statfs：整节跳过（不碰真实磁盘）", async () => {
    const checks = await diagnose({ cwd: readyRepo(), env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(checks.filter((c) => c.name.startsWith("磁盘"))).toEqual([]);
  });

  it("低于阈值（英文项目）：行名和文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const checks = await run(root, statfsWith({ [root]: 3 * GB, [STORE_PATH]: 6 * GB }));
    expect(check(checks, "Disk (working dir)")).toMatchObject({ level: "fail", detail: "3.0 GB free, below the 5 GB threshold" });
    expect(check(checks, "Disk (container storage)")).toMatchObject({ level: "ok", detail: "6.0 GB free" });
  });
});

describe("diagnose：机器资源", () => {
  /** 12 CPU / 24 GiB 机器的 podman info 输出（MemTotal 是字节）。 / The podman info output of a 12 CPU / 24 GiB machine (MemTotal in bytes). */
  const HOST_12_24 = `12 ${24 * 1024 ** 3}`;
  const run = (root: string, hostRes?: string) =>
    diagnose({ cwd: root, env: {}, run: runner({ image: true, hostRes }), forge: fakeGh(allLabels, []) });

  /** 把 onboard 生成的 `maxParallel: 1` 换成 n（模板试跑期写死 1，withConfig 插开头会被它覆盖）。 / Replace onboard's generated `maxParallel: 1` with n (the trial template hardcodes 1, which would override a withConfig insert placed earlier). */
  const withMaxParallel = (root: string, n: number) => {
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  maxParallel: 1,", `  maxParallel: ${n},`));
  };

  it("12 CPU / 24 GiB、maxParallel 2：ok，detail 写 CPU、内存、maxParallel 和建议值", async () => {
    const root = readyRepo();
    withMaxParallel(root, 2);
    const c = check(await run(root, HOST_12_24), "机器资源");
    expect(c).toMatchObject({ level: "ok" });
    expect(c?.detail).toContain("12 CPU");
    expect(c?.detail).toContain("24.0 GiB");
    expect(c?.detail).toContain("maxParallel 2");
    expect(c?.detail).toContain("建议 ≤ 4");
  });

  it("同一台机器 maxParallel 6：warn，fix 写建议值 4，并提醒其他控制进程和项目算总数", async () => {
    const root = readyRepo();
    withMaxParallel(root, 6);
    const c = check(await run(root, HOST_12_24), "机器资源");
    expect(c?.level).toBe("warn");
    expect(c?.detail).toContain("CPU 和内存都不够");
    expect(c?.fix).toContain("降到 4");
    expect(c?.fix).toContain("算进总数");
  });

  it("配了 runPolicy.resources：每槽按它算（cpus: 4 → 建议 1），detail 写缺的是 CPU", async () => {
    const root = readyRepo();
    withMaxParallel(root, 2);
    // onboard 生成的 runPolicy 是多行块（S05d4 预填 credentials），整块替换（写法同「运行策略」一节的用例）
    // onboard's generated runPolicy is a multi-line block (S05d4 prefills credentials); replace it whole (same as the run-policy describe's cases)
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace(/  runPolicy: \{[\s\S]*?\n  \},/, "  runPolicy: { resources: { cpus: 4 } },"));
    const c = check(await run(root, HOST_12_24), "机器资源");
    expect(c?.level).toBe("warn");
    expect(c?.detail).toContain("CPU 不够");
    expect(c?.fix).toContain("降到 1");
  });

  it("podman info 解析不出：没有这一行", async () => {
    expect(check(await run(readyRepo()), "机器资源")).toBeUndefined();
  });

  it("英文项目：行名 Machine resources，detail 是英文（模板的 maxParallel 1 也够）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const c = check(await run(root, HOST_12_24), "Machine resources");
    expect(c).toMatchObject({ level: "ok" });
    expect(c?.detail).toContain("enough for maxParallel 1");
  });
});

describe("diagnose：Blocked by", () => {
  const run = (tickets: Parameters<typeof fakeGh>[3]) =>
    diagnose({ cwd: readyRepo(), env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], true, tickets) });

  it("没有带 Sandcastle 标签的议题：通过", async () => {
    expect(check(await run({}), "Blocked by")?.level).toBe("ok");
  });

  it("引用都存在：通过，写明查了几个议题", async () => {
    const c = check(await run({ issues: [{ number: 5, body: "## Blocked by\n- #3\n" }, { number: 6, body: "无" }] }), "Blocked by");
    expect(c).toMatchObject({ level: "ok", detail: expect.stringContaining("2") });
  });

  it("引用了不存在的议题：警告，列出 #n → #m，提示改正", async () => {
    const issues = [
      { number: 5, body: "## Blocked by\n- #3\n- #99\n" },
      { number: 7, body: "## Blocked by\n- #99、#4\n" },
    ];
    const c = check(await run({ issues, missing: [99] }), "Blocked by");
    expect(c).toMatchObject({ level: "warn", fix: expect.stringContaining("Blocked by") });
    expect(c?.detail).toContain("#5 → #99");
    expect(c?.detail).toContain("#7 → #99");
    expect(c?.detail).not.toContain("#3");
  });

  it("单个 blocker 查询出错（不是 missing）：跳过这个 blocker", async () => {
    const c = check(await run({ issues: [{ number: 5, body: "## Blocked by\n- #8\n" }], failing: [8] }), "Blocked by");
    expect(c?.level).toBe("ok");
  });

  it("列议题失败：整项警告并附错误", async () => {
    const c = check(await run({ listError: true }), "Blocked by");
    expect(c).toMatchObject({ level: "warn", detail: expect.stringContaining("issue list 超时") });
  });
});

describe("diagnose：main 兜底测试", () => {
  const run = (tickets: Parameters<typeof fakeGh>[3]) =>
    diagnose({ cwd: readyRepo(), env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], true, tickets) });

  it("有开着的 main-broken 议题：警告，列出议题号，提示期间不自动合并", async () => {
    const c = check(await run({ mainBroken: [12, 15] }), "main 兜底测试");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.detail).toContain("#12、#15");
    expect(c?.fix).toContain("不自动合并");
  });

  it("没有开着的 main-broken 议题：通过（Sandcastle 议题不算）", async () => {
    expect(check(await run({ issues: [{ number: 5, body: "## Blocked by\n- #3\n" }] }), "main 兜底测试")?.level).toBe("ok");
  });

  it("列议题失败：整项警告并附错误", async () => {
    const c = check(await run({ listError: true }), "main 兜底测试");
    expect(c).toMatchObject({ level: "warn", detail: expect.stringContaining("issue list 超时") });
  });

  it("有议题（英文项目）：文案是英文，议题号用逗号连接", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], true, { mainBroken: [12] }) });
    expect(check(checks, "Main fallback test")).toMatchObject({ level: "warn", detail: expect.stringContaining("#12") });
  });
});

describe("diagnose：分议题范围", () => {
  const scopeCheck = (root: string, env: NodeJS.ProcessEnv) =>
    diagnose({ cwd: root, env, run: runner({ image: true }), forge: fakeGh(allLabels, []) });

  it("没设也不要求：ok，写明处理所有 Sandcastle 议题", async () => {
    expect(check(await scopeCheck(readyRepo(), {}), "分议题范围")).toMatchObject({ level: "ok", detail: "未设范围，处理所有 Sandcastle 议题" });
  });

  it("写法合法：ok，detail 是启动日志同一句", async () => {
    expect(check(await scopeCheck(readyRepo(), { SANDCASTLE_SCOPE: "label:owner:alice" }), "分议题范围")).toMatchObject({
      level: "ok",
      detail: "本次只处理：带 owner:alice 标签且带 Sandcastle 标签的议题",
    });
  });

  it(".sandcastle/.env 里的 SANDCASTLE_SCOPE 也算（命令行写进的环境变量优先）", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\nSANDCASTLE_SCOPE=label:team-b\n");
    expect(check(await scopeCheck(root, { SANDCASTLE_SCOPE: "label:team-a" }), "分议题范围")?.detail).toContain("team-a");
    expect(check(await scopeCheck(root, {}), "分议题范围")?.detail).toContain("team-b");
  });

  it("写法不合法：fail，detail 是解析错误", async () => {
    expect(check(await scopeCheck(readyRepo(), { SANDCASTLE_SCOPE: "foo:bar" }), "分议题范围")).toMatchObject({
      level: "fail",
      detail: expect.stringContaining("不认识"),
    });
  });

  it("required 打开但没设范围：fail，fix 写明两种设置方法", async () => {
    const root = readyRepo();
    withConfig(root, "scope: { required: true }");
    const c = check(await scopeCheck(root, {}), "分议题范围");
    expect(c).toMatchObject({ level: "fail", detail: "没设范围" });
    expect(c?.fix).toContain("SANDCASTLE_SCOPE");
    expect(c?.fix).toContain("--scope");
  });

  it("没设也不要求（英文项目）：文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    expect(check(await scopeCheck(root, {}), "Work scope")).toMatchObject({ level: "ok", detail: "No scope set; handling all Sandcastle tickets" });
  });
});

describe("diagnose：其他控制进程", () => {
  const now = new Date().toISOString();
  /** 开着一个 #5 的 Sandcastle 议题，评论按参数给。 / One open Sandcastle ticket #5, comments per the argument. */
  const claimedBy = (root: string, comments: { body: string; login: string; bot?: boolean }[], issues: { number: number; body: string }[] = [{ number: 5, body: "无" }]) =>
    diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], true, { issues, comments: Object.fromEntries(issues.map((i) => [i.number, comments])) }) });

  it("别的认领者有有效认领：warn，列出议题号和认领者", async () => {
    const c = check(await claimedBy(readyRepo(), [{ body: `${claimMarker("box-11111111", now)}\n\n开工`, login: "kobe4cn", bot: true }]), "其他控制进程");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.detail).toContain("#5");
    expect(c?.detail).toContain("box-11111111");
  });

  it("多个议题被认领：议题号之间用顿号连接", async () => {
    const c = check(
      await claimedBy(
        readyRepo(),
        [{ body: claimMarker("box-11111111", now), login: "kobe4cn", bot: true }],
        [
          { number: 5, body: "无" },
          { number: 7, body: "无" },
        ],
      ),
      "其他控制进程",
    );
    expect(c?.detail).toContain("#5");
    expect(c?.detail).toContain("、#7");
  });

  it("只有本机认领：ok", async () => {
    const root = readyRepo();
    const me = claimant(hostname(), resolve(root));
    expect(check(await claimedBy(root, [{ body: claimMarker(me, now), login: "kobe4cn", bot: true }]), "其他控制进程")).toMatchObject({ level: "ok" });
  });

  it("认领已过期：ok", async () => {
    const stale = new Date(Date.now() - 5 * 3600_000).toISOString();
    expect(check(await claimedBy(readyRepo(), [{ body: claimMarker("box-11111111", stale), login: "kobe4cn", bot: true }]), "其他控制进程")).toMatchObject({ level: "ok" });
  });

  it("agent 身份写的认领被忽略：ok", async () => {
    const root = readyRepo();
    withConfig(root, 'agentLogin: "sandcastle-agent[bot]"');
    expect(
      check(await claimedBy(root, [{ body: claimMarker("box-11111111", now), login: "sandcastle-agent[bot]", bot: true }]), "其他控制进程"),
    ).toMatchObject({ level: "ok" });
  });

  it("别的认领者有有效认领（英文项目）：文案是英文，议题号用括号和逗号", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const checks = await diagnose({
      cwd: root,
      env: {},
      run: runner({ image: true }),
      forge: fakeGh(allLabels, [], true, { issues: [{ number: 5, body: "无" }], comments: { 5: [{ body: claimMarker("box-11111111", now), login: "kobe4cn", bot: true }] } }),
    });
    expect(check(checks, "Other controllers")).toMatchObject({ level: "warn", detail: expect.stringContaining("#5 (box-11111111)") });
  });
});

describe("diagnose：通知", () => {
  /** 记录每次请求的假 fetch，每次都返回同一个 res / 抛同一个 err（不连网）。 */
  const fakeFetch = (res: Response | Error) => {
    const calls: { url: unknown; init: RequestInit | undefined }[] = [];
    return {
      calls,
      fetch: (async (url: unknown, init?: RequestInit) => {
        calls.push({ url, init });
        if (res instanceof Error) throw res;
        return res;
      }) as typeof fetch,
    };
  };
  const WEBHOOK = "https://hooks.example.invalid/secret";
  const withWebhook = (root: string) =>
    writeFileSync(join(root, ".sandcastle/.env"), `GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\nSANDPIPE_NOTIFY_WEBHOOK=${WEBHOOK}\n`);
  /** detail / fix 拼起来不该出现 webhook URL（URL 是凭据）。 */
  const noLeak = (c: Check | undefined) => `${c?.detail ?? ""}\n${c?.fix ?? ""}`;

  it("没配 webhook（.env 和宿主机环境里都没有）：ok「未配置，不发通知」，不发请求", async () => {
    const root = readyRepo();
    const { calls, fetch } = fakeFetch(new Response(null, { status: 200 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch });
    expect(check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK")).toMatchObject({ level: "ok", detail: "未配置，不发通知" });
    expect(calls).toEqual([]);
  });

  it("配了 webhook：发一次 HEAD，收到任何 HTTP 响应（如 405）都算连得上", async () => {
    const root = readyRepo();
    withWebhook(root);
    const { calls, fetch } = fakeFetch(new Response(null, { status: 405 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch });
    const c = check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK");
    expect(c).toMatchObject({ level: "ok", detail: "连得上" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: WEBHOOK, init: { method: "HEAD" } });
    expect(noLeak(c)).not.toContain(WEBHOOK);
  });

  it("网络错误：warn，detail 只写错误那一句", async () => {
    const root = readyRepo();
    withWebhook(root);
    const { fetch } = fakeFetch(new TypeError("fetch failed"));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch });
    const c = check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK");
    expect(c).toMatchObject({ level: "warn", detail: "fetch failed" });
    expect(noLeak(c)).not.toContain(WEBHOOK);
  });

  it("URL 不合法时错误消息里带出 URL：detail 先抹掉", async () => {
    const root = readyRepo();
    withWebhook(root);
    const { fetch } = fakeFetch(new TypeError(`Failed to parse URL from ${WEBHOOK}`));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch });
    const c = check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.detail).toContain("Failed to parse URL");
    expect(noLeak(c)).not.toContain(WEBHOOK);
  });

  it("没给 notifyFetch：跳过这一节", async () => {
    const root = readyRepo();
    withWebhook(root);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK")).toBeUndefined();
  });

  it("没配 webhook（英文项目）：文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const { calls, fetch } = fakeFetch(new Response(null, { status: 200 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch });
    expect(check(checks, "Notify generic SANDPIPE_NOTIFY_WEBHOOK")).toMatchObject({ level: "ok", detail: "not configured, no notifications" });
    expect(calls).toEqual([]);
  });

  it("--notify-test：用 notifier 发一条 test 消息，2xx 为 ok", async () => {
    const root = readyRepo();
    withWebhook(root);
    const { calls, fetch } = fakeFetch(new Response("{}", { status: 200 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch, notifyTest: true });
    const c = check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK");
    expect(c).toMatchObject({ level: "ok" });
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.method).toBe("POST");
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.event).toBe("test");
    expect(body.reason).toContain("doctor");
    expect(body.text).toContain("测试消息");
    expect(noLeak(c)).not.toContain(WEBHOOK);
  });

  it("--notify-test 非 2xx：warn，detail 写状态码", async () => {
    const root = readyRepo();
    withWebhook(root);
    const { calls, fetch } = fakeFetch(new Response("nope", { status: 500 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch, notifyTest: true });
    const c = check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK");
    expect(c).toMatchObject({ level: "warn", detail: expect.stringContaining("500") });
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.method).toBe("POST");
    expect(noLeak(c)).not.toContain(WEBHOOK);
  });

  it("--notify-test 配 --fix：不发测试消息，只做 HEAD 连通检查", async () => {
    const root = readyRepo();
    withWebhook(root);
    const { calls, fetch } = fakeFetch(new Response(null, { status: 200 }));
    // fix: true 而 readyRepo 的镜像 label 对不上哈希，会走重建：注入假 build，别碰宿主机的 podman（CI 上有 podman 会真建）
    // fix: true with readyRepo's image label not matching the hash triggers a rebuild: inject a fake build so the host's podman is untouched (CI has podman and would really build)
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch, notifyTest: true, fix: true, build: () => ({ ok: true, out: "" }) });
    expect(check(checks, "通知 generic SANDPIPE_NOTIFY_WEBHOOK")).toMatchObject({ level: "ok" });
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.method).toBe("HEAD");
  });

  it("--notify-test（英文项目）：test 消息的文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    withWebhook(root);
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const { calls, fetch } = fakeFetch(new Response("{}", { status: 200 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch, notifyTest: true });
    expect(check(checks, "Notify generic SANDPIPE_NOTIFY_WEBHOOK")).toMatchObject({ level: "ok" });
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body.event).toBe("test");
    expect(body.reason).toContain("doctor");
    expect(body.text).toContain("test message");
  });

  const FEISHU = "https://open.feishu.example.invalid/hook";
  const SECRET = "feishu-signing-secret-01";
  const FEISHU2 = "https://hooks.example.invalid/feishu2";
  /** 四个目标的配置：generic / feishu 带密钥 / slack 没配值 / feishu 声明了密钥变量但没值。 */
  const withMultiTargets = (root: string) =>
    withConfig(
      root,
      `notify: { env: "SANDPIPE_NOTIFY_WEBHOOK", targets: [{ env: "HOOK_A", format: "generic" }, { env: "HOOK_B", format: "feishu", secretEnv: "FEISHU_SECRET" }, { env: "HOOK_C", format: "slack" }, { env: "HOOK_D", format: "feishu", secretEnv: "FEISHU_D_SECRET" }] }`,
    );
  /** 通知相关的 detail / fix 拼起来不该出现任何 URL 或密钥（都是凭据）。 */
  const notifyNoLeak = (checks: Check[], prefix: string, values: string[]) => {
    const all = checks.filter((c) => c.name.startsWith(prefix)).map((c) => `${c.detail}\n${c.fix ?? ""}`).join("\n");
    for (const v of values) expect(all).not.toContain(v);
  };

  it("多目标：每个目标各出一条检查（名字带 format 和 env 变量名），缺值的报不存在，输出不含 URL 和密钥", async () => {
    const root = readyRepo();
    withMultiTargets(root);
    writeFileSync(join(root, ".sandcastle/.env"), `GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\nHOOK_A=${WEBHOOK}\nHOOK_B=${FEISHU}\nFEISHU_SECRET=${SECRET}\nHOOK_D=${FEISHU2}\n`);
    const { calls, fetch } = fakeFetch(new Response(null, { status: 405 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch });
    expect(check(checks, "通知 generic HOOK_A")).toMatchObject({ level: "ok", detail: "连得上" });
    expect(check(checks, "通知 feishu HOOK_B")).toMatchObject({ level: "ok", detail: "连得上" });
    expect(check(checks, "通知 slack HOOK_C")).toMatchObject({ level: "ok", detail: "未配置，不发通知" });
    // 声明了密钥变量但没设值：warn，只写变量名、不写值。 / A declared secret variable with no value: warn, the variable name only.
    expect(check(checks, "通知 feishu HOOK_D")).toMatchObject({ level: "warn", detail: expect.stringContaining("密钥变量 FEISHU_D_SECRET 没设值") });
    // 配了 URL 的目标各发一次 HEAD。 / One HEAD per configured target.
    expect(calls.map((c) => c.url).sort()).toEqual([WEBHOOK, FEISHU, FEISHU2].sort());
    notifyNoLeak(checks, "通知", [WEBHOOK, FEISHU, FEISHU2, SECRET]);
  });

  it("--notify-test 多目标：每个目标各发一条 test 消息、逐目标出结果，URL 和密钥不进检查输出", async () => {
    const root = readyRepo();
    withMultiTargets(root);
    writeFileSync(join(root, ".sandcastle/.env"), `GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\nHOOK_A=${WEBHOOK}\nHOOK_B=${FEISHU}\nFEISHU_SECRET=${SECRET}\nHOOK_D=${FEISHU2}\n`);
    const calls: { url: unknown; init: RequestInit | undefined }[] = [];
    const f = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(url === FEISHU ? "nope" : "ok", { status: url === FEISHU ? 500 : 200 });
    }) as typeof fetch;
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: f, notifyTest: true });
    expect(check(checks, "通知 generic HOOK_A")).toMatchObject({ level: "ok", detail: expect.stringContaining("200") });
    expect(check(checks, "通知 feishu HOOK_B")).toMatchObject({ level: "warn", detail: expect.stringContaining("500") });
    // 没配 URL 的目标在测试模式下也是失败（不是旧口径的 ok）。 / A target with no URL fails in test mode too (no longer the old ok).
    expect(check(checks, "通知 slack HOOK_C")).toMatchObject({ level: "warn", detail: "未配置，不发通知" });
    expect(check(checks, "通知 feishu HOOK_D")).toMatchObject({ level: "warn", detail: "密钥变量 FEISHU_D_SECRET 没设值" });
    // 配了 URL 的目标各恰好一次 POST，HOOK_C / HOOK_D 不发。 / Exactly one POST per configured target; HOOK_C / HOOK_D send none.
    expect(calls.map((c) => c.url).sort()).toEqual([WEBHOOK, FEISHU].sort());
    for (const c of calls) expect(c.init?.method).toBe("POST");
    notifyNoLeak(checks, "通知", [WEBHOOK, FEISHU, SECRET]);
  });

  it("--notify-test：.env 里 URL 变量写空值时取注入 env 的宿主机值发送，不报「未配置」（#1052）", async () => {
    const root = readyRepo();
    withConfig(root, `notify: { env: "SANDPIPE_NOTIFY_WEBHOOK", targets: [{ env: "HOOK_A", format: "generic" }] }`);
    // HOOK_A 在 .env 里是空串：逐键合并后应取注入 env 里的值（旧写法 { ...env, ...vars } 会被空串盖掉）。
    // HOOK_A is an empty string in .env: per-key merging should take the injected env's value (the old
    // { ...env, ...vars } spread let the empty string win).
    writeFileSync(join(root, ".sandcastle/.env"), `GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\nHOOK_A=\n`);
    const calls: { url: unknown; init: RequestInit | undefined }[] = [];
    const f = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const checks = await diagnose({ cwd: root, env: { HOOK_A: WEBHOOK }, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: f, notifyTest: true });
    expect(check(checks, "通知 generic HOOK_A")).toMatchObject({ level: "ok", detail: expect.stringContaining("200") });
    expect(calls.map((c) => c.url)).toEqual([WEBHOOK]);
    for (const c of calls) expect(c.init?.method).toBe("POST");
    notifyNoLeak(checks, "通知", [WEBHOOK]);
  });

  it("--notify-test 多目标（英文项目）：检查名、成功和密钥缺值的文案是英文", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    withConfig(root, `notify: { env: "SANDPIPE_NOTIFY_WEBHOOK", targets: [{ env: "HOOK_A", format: "generic" }, { env: "HOOK_B", format: "feishu", secretEnv: "FEISHU_SECRET" }] }`);
    writeFileSync(join(root, ".sandcastle/.env"), `GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\nHOOK_A=${WEBHOOK}\nHOOK_B=${FEISHU}\n`);
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const { calls, fetch } = fakeFetch(new Response("{}", { status: 200 }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), notifyFetch: fetch, notifyTest: true });
    expect(check(checks, "Notify generic HOOK_A")).toMatchObject({ level: "ok", detail: expect.stringContaining("test message delivered") });
    expect(check(checks, "Notify feishu HOOK_B")).toMatchObject({ level: "warn", detail: "secret variable FEISHU_SECRET has no value" });
    expect(calls.map((c) => c.url)).toEqual([WEBHOOK]);
    notifyNoLeak(checks, "Notify", [WEBHOOK, FEISHU]);
  });

  it("cli help 中英写明 --notify-test", () => {
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("[--notify-test] 发一条测试通知");
    expect(cli).toContain("[--notify-test] send a test notification");
  });
});

describe("diagnose 的出错分支", () => {
  it("准备好的项目全部通过", async () => {
    const root = readyRepo();
    // agentLogin 认下 .env token 的登录名（fakeGh 默认 agent-bot[bot]），agent 身份一项才是 ok（#202）
    withConfig(root, `agentLogin: "agent-bot[bot]"`);
    // 镜像是按当前 Containerfile 建的（label 记的哈希一致），沙箱镜像一项才不报过期
    const checks = await diagnose({
      cwd: root,
      env: {},
      run: runner({ image: true, label: containerfileHash(join(root, ".sandcastle/Containerfile")) }),
      forge: fakeGh(allLabels, []),
    });
    expect(checks.filter((c) => c.level !== "ok")).toEqual([]);
  });

  it(".env 的 GH_TOKEN 读不了 PR：不通过，说明缺什么权限", async () => {
    const root = readyRepo();
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], false) });
    expect(check(checks, "GH_TOKEN")).toMatchObject({ level: "fail", detail: expect.stringMatching(/PR.*403.*Pull requests/) });
  });

  it(".env 的 GH_TOKEN 读不了 issue（404）：不通过，fix 提示换 classic token（#460）", async () => {
    const root = readyRepo();
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], "issues404") });
    expect(check(checks, "GH_TOKEN")).toMatchObject({ level: "fail", detail: expect.stringContaining("404"), fix: expect.stringMatching(/classic.*repo/) });
  });

  it("在子目录运行、没有配置：仓库和配置都不通过", async () => {
    const root = nodeRepo();
    const checks = await diagnose({ cwd: join(root, "app"), env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "仓库")).toMatchObject({ level: "fail", detail: expect.stringContaining("不在仓库根目录") });
    expect(check(checks, "配置")).toMatchObject({ level: "fail", fix: expect.stringContaining("onboard") });
  });

  it("PROJECT.md 有不认识的标题：不通过", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), readFileSync(join(root, ".sandcastle/PROJECT.md"), "utf8") + "\n## 杂项\n\nx\n");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "PROJECT.md")).toMatchObject({ level: "fail", detail: expect.stringContaining("杂项") });
  });

  it("models.json 能用但有警告（别家档案没设 limitPattern 等）：警告", async () => {
    const root = readyRepo();
    const profile = { model: "x", env: { ANTHROPIC_BASE_URL: "https://example.com" } };
    const phases = Object.fromEntries(["prep", "implement", "review", "revise", "fix", "rebase"].map((p) => [p, ["other"]]));
    writeFileSync(join(root, ".sandcastle/models.json"), JSON.stringify({ profiles: { other: profile }, phases }));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "models.json")).toMatchObject({ level: "warn", detail: expect.stringContaining("limitPattern") });
    // 全部阶段都发到别家：不要求 Claude 凭据
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\n");
    const again = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(again, ".env")?.level).toBe("ok");
  });

  // #1258：SANDCASTLE_PROJECT_DIR 指到仓库外（配置目录本身，不带 .sandcastle 一层），models.json 与 .env 从那里读；
  // .env 不在仓库内时 git check-ignore 跳过、按通过。
  // #1258: with SANDCASTLE_PROJECT_DIR pointing outside the repository (the config directory itself, no .sandcastle
  // level), models.json and .env read from there; with .env outside the repo, git check-ignore is skipped and passes.
  it("SANDCASTLE_PROJECT_DIR 指到仓库外：models.json 与 .env 从那里读，git 忽略检查跳过", async () => {
    const root = readyRepo();
    const ext = mkdtempSync(join(tmpdir(), "sc-doctor-ext-"));
    writeFileSync(join(ext, "sandcastle.config.ts"), readFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "utf8"));
    // ext 的 models.json 用一个 root 里没有的档案名，看到它就说明读的是 ext 那份
    // ext's models.json uses a profile name absent from root's, so seeing it proves ext's copy is the one read
    writeFileSync(
      join(ext, "models.json"),
      JSON.stringify({ profiles: { outsider: { model: "ext-model", limitPattern: "quota" } }, phases: Object.fromEntries(["prep", "implement", "review", "revise", "fix", "rebase"].map((p) => [p, ["outsider"]])) }),
    );
    writeFileSync(join(ext, ".env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    process.env.SANDCASTLE_PROJECT_DIR = ext;
    try {
      const checks = await diagnose({ cwd: root, env: { SANDCASTLE_PROJECT_DIR: ext }, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
      expect(check(checks, "models.json")).toMatchObject({ level: "ok", detail: expect.stringContaining("outsider") });
      const envCheck = check(checks, ".env");
      expect(envCheck).toMatchObject({ level: "ok", detail: expect.stringContaining("仓库外") });
      expect(formatChecks(checks)).not.toContain("没被 git 忽略");
    } finally {
      delete process.env.SANDCASTLE_PROJECT_DIR;
    }
  });

  // #1258 review：PROJECT_DIR 指到仓库内的其他子目录时，models.json 失败与 .env 未被忽略的修复文案都写解析出的路径，
  // 不再写死 .sandcastle/.env、.sandcastle/.gitignore。
  // #1258 review: with PROJECT_DIR pointing at another subdirectory inside the repository, the fixes for a failing
  // models.json and an unignored .env name the resolved path instead of hard-coding .sandcastle/.env and .sandcastle/.gitignore.
  it("SANDCASTLE_PROJECT_DIR 指到仓库内子目录：models.json 与 .env 的修复文案写解析出的路径", async () => {
    const root = readyRepo();
    const sub = join(root, "conf");
    mkdirSync(sub);
    writeFileSync(join(sub, "sandcastle.config.ts"), readFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "utf8"));
    writeFileSync(join(sub, "models.json"), "{ not json");
    writeFileSync(join(sub, ".env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    process.env.SANDCASTLE_PROJECT_DIR = sub;
    try {
      const checks = await diagnose({ cwd: root, env: { SANDCASTLE_PROJECT_DIR: sub }, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
      const models = check(checks, "models.json");
      expect(models?.level).toBe("fail");
      expect(models?.fix).toContain(join(sub, ".env"));
      expect(models?.fix).not.toContain(".sandcastle/.env");
      const envCheck = check(checks, ".env");
      expect(envCheck?.level).toBe("fail");
      expect(envCheck?.fix).toContain("conf/.env");
      expect(envCheck?.fix).not.toContain(".sandcastle/.gitignore");
    } finally {
      delete process.env.SANDCASTLE_PROJECT_DIR;
    }
  });

  it("models.json 没写 verify / accept：级别仍 ok，行尾注明沿用哪个阶段、按 PHASES 排序（#905）", async () => {
    const root = readyRepo();
    const config = JSON.parse(readFileSync(join(root, ".sandcastle/models.json"), "utf8")) as { phases: Record<string, string[]> };
    delete config.phases.verify;
    delete config.phases.accept;
    writeFileSync(join(root, ".sandcastle/models.json"), JSON.stringify(config));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    const detail = check(checks, "models.json")?.detail ?? "";
    expect(detail).toContain("（verify 未配置，沿用 implement）");
    expect(detail).toContain("（accept 未配置，沿用 review）");
    expect(detail.indexOf("verify 未配置")).toBeLessThan(detail.indexOf("accept 未配置"));
  });

  it("models.json phases 配齐（模板）：不出现「未配置」的说明（#905）", async () => {
    const root = readyRepo();
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "models.json")).toMatchObject({ level: "ok", detail: expect.not.stringContaining("未配置") });
  });

  it("models.json 缺 verify / accept（英文项目）：说明是英文（#905）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    const modelsPath = join(root, ".sandcastle/models.json");
    const config = JSON.parse(readFileSync(modelsPath, "utf8")) as { phases: Record<string, string[]> };
    delete config.phases.verify;
    delete config.phases.accept;
    writeFileSync(modelsPath, JSON.stringify(config));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "models.json")).toMatchObject({ level: "ok", detail: expect.stringContaining("(verify not set, using implement's)") });
    expect(check(checks, "models.json")?.detail).toContain("(accept not set, using review's)");
  });

  it("podman 没起来：不通过，提示 podman machine start", async () => {
    const root = readyRepo();
    const run: Runner = (cmd, args) =>
      cmd === "podman" ? { ok: false, out: "Cannot connect to Podman\nmore" } : runner({ image: true })(cmd, args);
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "沙箱镜像")).toMatchObject({
      level: "fail",
      detail: "podman 用不了：Cannot connect to Podman",
      fix: expect.stringContaining("podman machine start"),
    });
  });

  it("配置里自定义了 sandbox：不查 podman", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        "export default defineProject({",
        "export default defineProject({\n  sandbox: () => ({}) as never,",
      ),
    );
    const run: Runner = (cmd, args) => {
      if (cmd === "podman") throw new Error("不该调 podman");
      return runner({ image: true })(cmd, args);
    };
    const checks = await diagnose({ cwd: root, env: {}, run, forge: fakeGh(allLabels, []) });
    expect(check(checks, "沙箱镜像")).toMatchObject({ level: "ok", detail: expect.stringContaining("自定义") });
  });

  it("config 声明了 hostEnvFiles：缺的文件警告并给修法，补上后通过", async () => {
    const root = readyRepo();
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  isolation: {", '  isolation: {\n    hostEnvFiles: [".env.test"],'));
    const base = { cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) };
    expect(check(await diagnose(base), "宿主机 env 文件")).toMatchObject({
      level: "warn",
      detail: expect.stringContaining(".env.test"),
      fix: expect.stringContaining(".env.example"),
    });

    writeFileSync(join(root, ".env.test"), "TEST_DB=x\n");
    expect(check(await diagnose(base), "宿主机 env 文件")).toMatchObject({ level: "ok", detail: ".env.test" });
  });

  it("没声明 hostEnvFiles：扫 config 源码里的 .env 字面量，排除 .sandcastle/ 下的、示例文件和 .envrc", async () => {
    const root = readyRepo();
    rmSync(join(root, ".env"));
    const config = join(root, ".sandcastle/sandcastle.config.ts");
    writeFileSync(
      config,
      `import { existsSync } from "node:fs";\nconst files = [".env", '.sandcastle/.env', \`.env.example\`, ".env.sample", ".envrc"].filter(existsSync);\n` +
        readFileSync(config, "utf8"),
    );
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    const host = check(checks, "宿主机 env 文件");
    expect(host?.level).toBe("warn");
    expect(host?.detail).toMatch(/读取的 \.env 在宿主机上不存在/);
  });

  it("只缺 needs-triage / sandcastle:trusted（用到时自动建）：通过", async () => {
    const root = readyRepo();
    const labels = allLabels.filter((l) => l !== DEFAULT_LABELS.needsTriage && l !== DEFAULT_LABELS.trusted);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, []) });
    const labelCheck = check(checks, "标签");
    expect(labelCheck?.level).toBe("ok");
    expect(labelCheck?.detail).toMatch(/用到时自动建/);
    expect(labelCheck?.detail).toContain("needs-triage");
    expect(labelCheck?.detail).toContain("sandcastle:trusted");
  });

  it("只缺 sandcastle:waiting-main（用到时自动建）：通过", async () => {
    const root = readyRepo();
    const labels = allLabels.filter((l) => l !== DEFAULT_LABELS.waitingMain);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, []) });
    const labelCheck = check(checks, "标签");
    expect(labelCheck?.level).toBe("ok");
    expect(labelCheck?.detail).toMatch(/用到时自动建/);
    expect(labelCheck?.detail).toContain("sandcastle:waiting-main");
  });

  it("只缺 sandcastle:accept-failed（用到时自动建）：通过", async () => {
    const root = readyRepo();
    const labels = allLabels.filter((l) => l !== DEFAULT_LABELS.acceptFailed);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, []) });
    const labelCheck = check(checks, "标签");
    expect(labelCheck?.level).toBe("ok");
    expect(labelCheck?.detail).toMatch(/用到时自动建/);
    expect(labelCheck?.detail).toContain("sandcastle:accept-failed");
  });

  it("只缺 sandcastle:human-merge：不通过（不在 AUTO_LABELS 里）；--fix 用 LABEL_META 的颜色和中文说明补建（#640）", async () => {
    const root = readyRepo();
    const labels = allLabels.filter((l) => l !== DEFAULT_LABELS.humanMerge);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, []) });
    const labelCheck = check(checks, "标签");
    expect(labelCheck?.level).toBe("fail");
    expect(labelCheck?.detail).toContain("sandcastle:human-merge");
    expect(labelCheck?.detail).not.toContain("用到时自动建");
    expect(labelCheck?.fix).toContain("doctor --fix");

    // fix: true 而 readyRepo 的镜像 label 对不上哈希，会走重建：注入假 build，别碰宿主机的 podman（CI 上有 podman 会真建，#644 CI 超时的根因）
    // fix: true with readyRepo's image label not matching the hash triggers a rebuild: inject a fake build so the host's podman is untouched (CI has podman and would really build; the root cause of #644's CI timeout)
    const created: string[][] = [];
    const fixed = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, created), fix: true, build: () => ({ ok: true, out: "" }) });
    expect(check(fixed, "标签")).toMatchObject({ level: "ok", detail: expect.stringContaining("sandcastle:human-merge") });
    expect(created).toContainEqual([
      "label",
      "create",
      "sandcastle:human-merge",
      "--color",
      "8b0000",
      "--description",
      "带这个标签的议题全部通过后也不自动合并，留给人合并",
    ]);
  });

  it("只缺 sandcastle:no-accept：不通过（不在 AUTO_LABELS 里）；--fix 用 LABEL_META 的颜色和中文说明补建（#654）", async () => {
    const root = readyRepo();
    const labels = allLabels.filter((l) => l !== DEFAULT_LABELS.noAccept);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, []) });
    const labelCheck = check(checks, "标签");
    expect(labelCheck?.level).toBe("fail");
    expect(labelCheck?.detail).toContain("sandcastle:no-accept");
    expect(labelCheck?.detail).not.toContain("用到时自动建");
    expect(labelCheck?.fix).toContain("doctor --fix");

    // fix: true 而 readyRepo 的镜像 label 对不上哈希，会走重建：注入假 build，别碰宿主机的 podman（同 #640 用例）
    // fix: true with readyRepo's image label not matching the hash triggers a rebuild: inject a fake build so the host's podman is untouched (same as the #640 case)
    const created: string[][] = [];
    const fixed = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, created), fix: true, build: () => ({ ok: true, out: "" }) });
    expect(check(fixed, "标签")).toMatchObject({ level: "ok", detail: expect.stringContaining("sandcastle:no-accept") });
    expect(created).toContainEqual([
      "label",
      "create",
      "sandcastle:no-accept",
      "--color",
      "e99695",
      "--description",
      "人打的：带这个标签的 PR 跳过 PR 验收",
    ]);
  });

  it("只缺 flaky / main-broken（用到时自动建）：通过；gh 没登录：平台不通过、不再查标签", async () => {
    const root = readyRepo();
    const labels = allLabels.filter((l) => l !== DEFAULT_LABELS.flaky && l !== DEFAULT_LABELS.mainBroken);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(labels, []) });
    expect(check(checks, "标签")).toMatchObject({ level: "ok", detail: expect.stringContaining("用到时自动建") });

    const loggedOut = githubForge(() => {
      throw new Error("not logged in");
    });
    const out = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: loggedOut });
    expect(check(out, "平台（github）")?.level).toBe("fail");
    expect(check(out, "标签")).toBeUndefined();
  });
});

describe("diagnose：.claude/ 文件与版本", () => {
  it("skill 被改过：警告并提示 update；有新版本：警告并提示 upgrade；已是最新：通过", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".claude/skills/prep-ticket/SKILL.md"), "旧版");
    const base = { cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) };
    const checks = await diagnose({ ...base, latest: async () => "99.0.0" });
    expect(check(checks, "Claude 文件")).toMatchObject({ level: "warn", fix: "sandpipe update" });
    expect(check(checks, "版本")).toMatchObject({ level: "warn", fix: expect.stringContaining("upgrade") });

    const ok = await diagnose({ ...base, latest: async () => VERSION });
    expect(check(ok, "版本")?.level).toBe("ok");
    expect(check(await diagnose(base), "版本")).toBeUndefined();
  });

  it("fill-project-docs skill 被改过：警告并提示 update", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".claude/skills/fill-project-docs/SKILL.md"), "旧版");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(checks, "Claude 文件")).toMatchObject({ level: "warn", fix: "sandpipe update" });
    expect(check(checks, "Claude 文件")?.detail).toContain(".claude/skills/fill-project-docs/SKILL.md");
  });

  it("全局 skill 装过但不是当前版本：警告（它会盖过项目里的）；没装或已是当前版本：不提", async () => {
    const root = readyRepo();
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const base = { cwd: root, env: { HOME: home }, run: runner({ image: true }), forge: fakeGh(allLabels, []) };
    const globalWarn = (cs: Check[]) => cs.filter((c) => c.name === "Claude 文件" && c.detail.includes("全局"));
    expect(globalWarn(await diagnose(base))).toEqual([]);
    installGlobalSkill(join(home, ".claude"));
    expect(globalWarn(await diagnose(base))).toEqual([]);
    writeFileSync(join(home, ".claude/skills/prep-ticket/SKILL.md"), "旧版");
    expect(globalWarn(await diagnose(base))).toMatchObject([{ level: "warn", fix: "sandpipe update" }]);
  });
});

describe("diagnose：沙箱用到的文件是否已推送", () => {
  it("远端没有 .claude/ 和 .gitignore：警告并提示提交推送", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true, pushed: false }), forge: fakeGh([], []) });
    const c = checks.find((x) => x.name === "已推送")!;
    expect(c.level).toBe("warn");
    expect(c.detail).toContain(".claude/settings.json");
    expect(c.fix).toContain("推送");
  });
});

describe("diagnose：agent 身份（#191）", () => {
  it("没配 agentApp、.env 的 token 和宿主机是同一个账号：agent 身份不通过，fix 写配 agentApp 或换机器人 token；大小写和 [bot] 后缀不影响判断", async () => {
    const root = readyRepo();
    const base = { cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], true, {}, { host: "kobe4cn", agent: "kobe4cn" }) };
    const c = check(await diagnose(base), "agent 身份");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.detail).toContain("同一个账号");
    expect(c?.fix).toContain("agentApp");
    expect(c?.fix).toContain("另一个机器人账号的 token");
    // 宿主机 Kobe4cn、token 侧 kobe4cn[bot]：转小写、去 [bot] 后缀算同一个账号
    const cased = await diagnose({ ...base, forge: fakeGh(allLabels, [], true, {}, { host: "Kobe4cn", agent: "kobe4cn[bot]" }) });
    expect(check(cased, "agent 身份")).toMatchObject({ level: "fail" });
    // 两边不同账号（fakeGh 默认）：没配 agentLogin 时是 warn（#202，下面的用例单测）
    const fine = await diagnose({ ...base, forge: fakeGh(allLabels, []) });
    expect(check(fine, "agent 身份")).toMatchObject({ level: "warn" });
  });

  it("没配 agentApp、没配 agentLogin：token 和宿主机不同账号也只是 warn，detail 写 agent 登录名，fix 给出要填的值（#202）", async () => {
    const root = readyRepo();
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    const c = check(checks, "agent 身份");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.detail).toContain("agent-bot[bot]");
    expect(c?.detail).toContain("kobe4cn");
    expect(c?.fix).toContain('agentLogin: "agent-bot[bot]"');
    expect(c?.fix).toContain("有写权限");
  });

  it("配了 agentLogin 且和 token 查到的一致（剥 [bot] 后缀也算）：ok；配错：warn 且 fix 给出查到的登录名（#202）", async () => {
    const root = readyRepo();
    withConfig(root, `agentLogin: "agent-bot"`);
    const fine = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    expect(check(fine, "agent 身份")).toMatchObject({ level: "ok", detail: expect.stringContaining("agent-bot[bot]") });
    const wrong = readyRepo();
    withConfig(wrong, `agentLogin: "someone-else"`);
    const c = check(await diagnose({ cwd: wrong, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) }), "agent 身份");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.detail).toContain("someone-else");
    expect(c?.detail).toContain("agent-bot[bot]");
    expect(c?.fix).toContain("agentLogin");
    expect(c?.fix).toContain('"agent-bot[bot]"');
  });

  it("配了 agentApp：.env 不写 GH_TOKEN 也不报缺，平台段用签出的 token 探权限，agent 身份与宿主机不同，全部通过", async () => {
    const root = readyRepo();
    // 私钥放仓库外（#238 起仓库内的私钥会让「凭据读取路径」警告），这一条用例才仍然全绿
    withConfig(root, `agentApp: ${JSON.stringify(agentApp(root, "sandcastle-agent[bot]", mkdtempSync(join(tmpdir(), "keys-"))))}`);
    writeFileSync(join(root, ".sandcastle/.env"), "CLAUDE_CODE_OAUTH_TOKEN=y\n");
    const checks = await diagnose({
      cwd: root,
      env: {},
      run: runner({ image: true, label: containerfileHash(join(root, ".sandcastle/Containerfile")) }),
      forge: fakeGh(allLabels, []),
      agentFetch: mintFetch(),
    });
    expect(check(checks, ".env")?.level).toBe("ok");
    expect(check(checks, "GH_TOKEN")).toMatchObject({ level: "ok" });
    expect(check(checks, "agent 身份")).toMatchObject({ level: "ok", detail: expect.stringContaining("sandcastle-agent[bot]") });
    expect(checks.filter((c) => c.level !== "ok")).toEqual([]);
  });

  it("私钥路径不存在：GH_TOKEN 不通过，fix 带私钥路径和 App 安装检查", async () => {
    const root = readyRepo();
    const app = agentApp(root);
    withConfig(root, `agentApp: ${JSON.stringify({ ...app, privateKeyPath: join(root, "no-such-key.pem") })}`);
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), agentFetch: mintFetch() });
    const c = check(checks, "GH_TOKEN");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.fix).toContain("no-such-key.pem");
    expect(c?.fix).toContain("已安装到本仓库");
  });

  it("签 token 失败（假 fetch 回 401）：GH_TOKEN 不通过，detail 带状态码、不带凭据", async () => {
    const root = readyRepo();
    withConfig(root, `agentApp: ${JSON.stringify(agentApp(root))}`);
    writeFileSync(join(root, ".sandcastle/.env"), "CLAUDE_CODE_OAUTH_TOKEN=y\n");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []), agentFetch: mintFetch(401) });
    const c = check(checks, "GH_TOKEN");
    expect(c).toMatchObject({ level: "fail", detail: expect.stringContaining("401") });
    // detail 里不能出现私钥内容或 JWT（凭据不进日志）
    expect(c?.detail).not.toMatch(/PRIVATE KEY/);
    expect(c?.detail).not.toMatch(/eyJ/);
  });

  it("配了 agentApp、agentLogin 配成宿主机账号：agent 身份不通过，fix 写改成 App 的 bot 登录名", async () => {
    const root = readyRepo();
    withConfig(root, `agentApp: ${JSON.stringify(agentApp(root))}`);
    writeFileSync(join(root, ".sandcastle/.env"), "CLAUDE_CODE_OAUTH_TOKEN=y\n");
    const checks = await diagnose({
      cwd: root,
      env: {},
      run: runner({ image: true, label: containerfileHash(join(root, ".sandcastle/Containerfile")) }),
      forge: fakeGh(allLabels, [], true, {}, { host: "sandcastle-agent" }),
      agentFetch: mintFetch(),
    });
    const c = check(checks, "agent 身份");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.fix).toContain("bot 登录名");
  });

  it("平台没有 tokenLogin（自定义 forge）：agent 身份按无法核对报 ok", async () => {
    const root = readyRepo();
    const forge = { ...fakeGh(allLabels, []), tokenLogin: undefined };
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge });
    expect(check(checks, "agent 身份")).toMatchObject({ level: "ok", detail: expect.stringContaining("无法核对") });
  });

  it("GitLab：.env 的 GITLAB_TOKEN 和宿主机 glab 是同一个账号：agent 身份不通过，fix 写建 project access token 填进 .env（#192）", async () => {
    const root = readyRepo();
    // readyRepo 写的是 GH_TOKEN，GitLab 用 GITLAB_TOKEN（forge.tokenEnv）
    writeFileSync(join(root, ".sandcastle/.env"), "GITLAB_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGlab(allLabels, { host: "kobe4cn", agent: "kobe4cn" }) });
    const c = check(checks, "agent 身份");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.detail).toContain("同一个账号");
    expect(c?.fix).toContain("project access token");
    expect(c?.fix).toContain("GITLAB_TOKEN");
    // 两边不同账号（fakeGlab 默认）：没配 agentLogin 时是 warn（#202，下面的用例单测）
    const fine = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGlab(allLabels, { host: "kobe4cn", agent: "agent-bot" }) });
    expect(check(fine, "agent 身份")).toMatchObject({ level: "warn" });
  });

  it("GitLab：没配 agentLogin 时不同账号 warn、配对后 ok（#202）", async () => {
    // 配置经动态 import 读入会被模块缓存：改同一份文件再 diagnose 不生效，配对的用例另起一个仓库
    const root = readyRepo();
    writeFileSync(join(root, ".sandcastle/.env"), "GITLAB_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    const c = check(await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGlab(allLabels, { host: "kobe4cn", agent: "agent-bot" }) }), "agent 身份");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.fix).toContain('agentLogin: "agent-bot"');
    const paired = readyRepo();
    withConfig(paired, `agentLogin: "agent-bot"`);
    writeFileSync(join(paired, ".sandcastle/.env"), "GITLAB_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    expect(check(await diagnose({ cwd: paired, env: {}, run: runner({ image: true }), forge: fakeGlab(allLabels, { host: "kobe4cn", agent: "agent-bot" }) }), "agent 身份")).toMatchObject({ level: "ok" });
  });

  it("agent 身份的文案是英文（GitLab、英文项目）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GITLAB_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGlab(allLabels, { host: "kobe4cn", agent: "kobe4cn" }) });
    const c = check(checks, "Agent identity");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.detail).toContain("same account");
    expect(c?.fix).toContain("project access token");
  });

  it("agent 身份的文案是英文（英文项目）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, [], true, {}, { host: "kobe4cn", agent: "kobe4cn" }) });
    const c = check(checks, "Agent identity");
    expect(c).toMatchObject({ level: "fail" });
    expect(c?.detail).toContain("same account");
    expect(c?.fix).toContain("another bot account");
  });

  it("agentLogin 没配的 warn 文案是英文（英文项目，#202）", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/.env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "");
    const checks = await diagnose({ cwd: root, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) });
    const c = check(checks, "Agent identity");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.detail).toContain("agentLogin isn't configured");
    expect(c?.fix).toContain('Set agentLogin: "agent-bot[bot]"');
  });
});

describe("diagnose：GitLab Runner（#1099）", () => {
  // 前面的「文案是英文」用例把终端语言留在 en：这一 describe 直接调 gitlabRunnerCheck，不经过 diagnose 按项目
  // 配置设语言，得自己拨回 zh（vitest 全局默认也是 zh）。
  // The earlier "copy is English" cases leave the terminal language at en; this describe calls gitlabRunnerCheck
  // directly, without diagnose setting the language from the project config, so it pins zh itself (the vitest-wide
  // default is zh too).
  beforeEach(() => setTermLanguage("zh", {}));
  /** 只写 .gitlab-ci.yml 的临时目录：这一项只看这一个文件在不在。 / A temp dir holding just a .gitlab-ci.yml: the check only looks for that one file. */
  const ciRepo = () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-runner-"));
    writeFileSync(join(root, ".gitlab-ci.yml"), "test:\n  script: [\"pnpm test\"]\n");
    return root;
  };
  /** 假 run：glab api 按给定值出；null 模拟命令失败。 / A fake run: glab api answers with the given value; null simulates a failing command. */
  const runOf = (glabOut: string | null): Runner => (cmd, args) =>
    cmd === "glab" && args[0] === "api" ? (glabOut === null ? { ok: false, out: "" } : { ok: true, out: glabOut }) : { ok: false, out: "unexpected" };
  /** 记参数的假 run：glab api 出给定值，同时把参数记进 calls 供断言。 / A fake run recording args: glab api answers with the given value and records the args into calls. */
  const runRecording = (glabOut: string, calls: string[][]): Runner => (cmd, args) => {
    if (cmd === "glab" && args[0] === "api") {
      calls.push([...args]);
      return { ok: true, out: glabOut };
    }
    return { ok: false, out: "unexpected" };
  };

  it("调用参数不带 type：查 projects/:id/runners（项目可用的全部 Runner，不按项目级过滤），分页参数带 per_page=100&page=1（#1252）", () => {
    const root = ciRepo();
    const calls: string[][] = [];
    const c = gitlabRunnerCheck(runRecording('[{"id":9,"status":"online"}]', calls), root, "all", "gitlab");
    expect(calls).toEqual([["api", "projects/:id/runners?per_page=100&page=1"]]);
    expect(calls.map((a) => a.join(" ")).join(" ")).not.toContain("type=");
    expect(c).toMatchObject({ level: "ok" });
    rmSync(root, { recursive: true, force: true });
  });

  it("第一页 100 台全离线、第二页有在线 Runner：ok，不再误报「没有 Runner」（#1252）", () => {
    const root = ciRepo();
    // 按页出输出的假 run：第一页 100 台离线（满页翻页继续）、第二页一台在线
    // A page-aware fake run: page 1 holds 100 offline runners (a full page keeps paging), page 2 one online
    const offline = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i, status: "offline" })));
    const run: Runner = (cmd, args) => {
      if (cmd !== "glab" || args[0] !== "api") return { ok: false, out: "unexpected" };
      const page = Number(/page=(\d+)$/.exec(args[1] ?? "")?.[1] ?? 0);
      return { ok: true, out: page === 1 ? offline : '[{"id":100,"status":"online"}]' };
    };
    const c = gitlabRunnerCheck(run, root, "all", "gitlab");
    expect(c).toMatchObject({ level: "ok" });
    rmSync(root, { recursive: true, force: true });
  });

  it("只有第一页 20 台（短页即停）：只请求一页（#1252 翻页语义不影响单页小项目）", () => {
    const root = ciRepo();
    const calls: string[][] = [];
    const c = gitlabRunnerCheck(runRecording("[]", calls), root, "all", "gitlab");
    expect(calls).toEqual([["api", "projects/:id/runners?per_page=100&page=1"]]);
    expect(c?.level).toBe("warn");
    rmSync(root, { recursive: true, force: true });
  });

  it("forge 不是 gitlab、没有 .gitlab-ci.yml、checks 是 none：不出这一项", () => {
    const root = ciRepo();
    const bare = mkdtempSync(join(tmpdir(), "doctor-runner-"));
    const run = runOf("[]");
    expect(gitlabRunnerCheck(run, root, "all", "github")).toBeUndefined();
    expect(gitlabRunnerCheck(run, bare, "all", "gitlab")).toBeUndefined();
    expect(gitlabRunnerCheck(run, root, "none", "gitlab")).toBeUndefined();
    // forge 名取不到（配置加载失败等）同样不出
    // A missing forge name (config failed to load etc.) yields no row either
    expect(gitlabRunnerCheck(run, root, "all", undefined)).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });

  it("没有可用的在线 Runner：warn（含群组、共享都算上后仍没有），fix 提 sandpipe runner setup 或 checks none", () => {
    const root = ciRepo();
    const c = gitlabRunnerCheck(runOf("[]"), root, "all", "gitlab");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.detail).toContain("没有可用的在线 Runner");
    expect(c?.detail).toContain("项目、群组、共享 Runner 都算");
    expect(c?.fix).toContain("sandpipe runner setup");
    expect(c?.fix).toContain('checks: "none"');
    rmSync(root, { recursive: true, force: true });
  });

  it("glab 查询失败或返回解析不了：warn 不报 ok", () => {
    const root = ciRepo();
    // null 命令失败、非 JSON、非数组、元素缺字符串 status、paused / active 非布尔，各回 warn
    // null failing command, non-JSON, non-array, an element lacking a string status, a non-boolean
    // paused / active — each warns
    for (const out of [null, "不是 JSON", '{"a":1}', '[{"id":1}]', '[{"status":7}]', '[{"id":9,"status":"online","active":"yes"}]', '[{"id":9,"status":"online","paused":3}]']) {
      expect(gitlabRunnerCheck(runOf(out), root, "all", "gitlab")?.level).toBe("warn");
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("有在线的项目 Runner：ok（不按 sandpipe 标签过滤，用户自己注册的也算）", () => {
    const root = ciRepo();
    const c = gitlabRunnerCheck(runOf('[{"id":7,"status":"offline"},{"id":9,"status":"online","tag_list":["self-made"]}]'), root, "all", "gitlab");
    expect(c).toMatchObject({ level: "ok" });
    rmSync(root, { recursive: true, force: true });
  });

  it("instance / group 类型的在线 Runner 也算可用：ok", () => {
    const root = ciRepo();
    for (const type of ["instance_type", "group_type"]) {
      const c = gitlabRunnerCheck(runOf(`[{"id":9,"status":"online","runner_type":"${type}"}]`), root, "all", "gitlab");
      expect(c, type).toMatchObject({ level: "ok" });
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("在线但被暂停：warn（paused true 或 active false 都算暂停）", () => {
    const root = ciRepo();
    expect(gitlabRunnerCheck(runOf('[{"id":9,"status":"online","paused":true}]'), root, "all", "gitlab")?.level).toBe("warn");
    expect(gitlabRunnerCheck(runOf('[{"id":9,"status":"online","active":false}]'), root, "all", "gitlab")?.level).toBe("warn");
    rmSync(root, { recursive: true, force: true });
  });

  it("在线且 paused: false、active: true：ok（字段缺失同样按没暂停）", () => {
    const root = ciRepo();
    expect(gitlabRunnerCheck(runOf('[{"id":9,"status":"online","paused":false,"active":true}]'), root, "all", "gitlab")?.level).toBe("ok");
    rmSync(root, { recursive: true, force: true });
  });

  it("paused 不是布尔值：形状不对，warn 不报 ok", () => {
    const root = ciRepo();
    expect(gitlabRunnerCheck(runOf('[{"id":9,"status":"online","paused":"yes"}]'), root, "all", "gitlab")?.level).toBe("warn");
    rmSync(root, { recursive: true, force: true });
  });

  it("英文文案：可用与不可用的 detail 都写 available runner（#1102）", () => {
    const root = ciRepo();
    setTermLanguage("en", {});
    const ok = gitlabRunnerCheck(runOf('[{"id":9,"status":"online","paused":false}]'), root, "all", "gitlab");
    expect(ok?.detail).toContain("available runner");
    const warn = gitlabRunnerCheck(runOf("[]"), root, "all", "gitlab");
    expect(warn?.detail).toContain("No online runner available to the project");
    setTermLanguage("zh", {});
    rmSync(root, { recursive: true, force: true });
  });

  it("diagnose 接上了这一项：GitLab 项目有 .gitlab-ci.yml 时按 runner 查询结果给 warn / ok", async () => {
    const root = readyRepo();
    writeFileSync(join(root, ".gitlab-ci.yml"), "test:\n  script: [\"pnpm test\"]\n");
    writeFileSync(join(root, ".sandcastle/.env"), "GITLAB_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=y\n");
    const none = await diagnose({ cwd: root, env: {}, run: runner({ image: true, glabRunners: "[]" }), forge: fakeGlab(allLabels) });
    const c = check(none, "GitLab Runner");
    expect(c).toMatchObject({ level: "warn" });
    expect(c?.fix).toContain("sandpipe runner setup");
    const online = await diagnose({ cwd: root, env: {}, run: runner({ image: true, glabRunners: '[{"id":9,"status":"online"}]' }), forge: fakeGlab(allLabels) });
    expect(check(online, "GitLab Runner")).toMatchObject({ level: "ok" });
    // GitHub 项目（同样有 .gitlab-ci.yml）不出这一项
    // A GitHub project with the same .gitlab-ci.yml gets no such row
    const ghRoot = readyRepo();
    writeFileSync(join(ghRoot, ".gitlab-ci.yml"), "test:\n  script: [\"pnpm test\"]\n");
    expect(check(await diagnose({ cwd: ghRoot, env: {}, run: runner({ image: true }), forge: fakeGh(allLabels, []) }), "GitLab Runner")).toBeUndefined();
  });
});
