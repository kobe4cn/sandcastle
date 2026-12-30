// onboard：探测项目事实、生成配置与 PROJECT.md 草稿、登记 hook。生成的文件要能被流水线直接加载。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { detectProject, parseRemoteUrl, pyprojectHasDevExtra, pyprojectHasDevGroup, pyprojectName, type ProjectFacts, type ServiceEnvKey } from "../src/detect.ts";
import { credentialUniverse, PHASES } from "../src/models.ts";
import { resolveServices } from "../src/services.ts";
import { checkCapabilities } from "../src/sandbox/capabilities.ts";
import { phaseCredentials } from "../src/sandbox/credentials.ts";
import { stageMounts } from "../src/sandbox/mounts.ts";
import { networkScope } from "../src/sandbox/network.ts";
import { agentDoneLine, agentFailureMessage, agentStartHint, agentWritable, applyLangArg, assertRepoRoot, configSource, containerfileSource, detectSummary, envStepHint, filesSummary, hasGlobalSkill, hostServiceKeys, installFiles, installGlobalSkill, internalNetworkHint, isOwnDraft, languageLine, languageSource, outputCollector, prefixLines, pushStepHint, staleGlobalSkillFiles, projectDocDraft, mergeGitignore, mergeSettings, onboard, onboardPrompt, questionsOnlyPrecheck, questionsPrompt, TYPES_ENTRY, updateClaudeFiles, validationSummary } from "../src/onboard.ts";
import { loadProject } from "../src/profile.ts";
import { OPEN_QUESTIONS } from "../src/open-questions.ts";
import { setTermLanguage } from "../src/term.ts";
import { parseProjectDoc, SECTIONS, SECTIONS_EN } from "../src/project-doc.ts";
import { nodeRepo, pythonRepo } from "./fixtures.ts";

const containerTemplate = readFileSync(new URL("../templates/.sandcastle/Containerfile", import.meta.url), "utf8");

describe("parseRemoteUrl", () => {
  it("认出 GitHub / GitLab 的 ssh 与 https 地址，自建 GitLab 带子组", () => {
    expect(parseRemoteUrl("git@github.com:acme/shop.git")).toEqual({ kind: "github", host: "github.com", path: "acme/shop" });
    expect(parseRemoteUrl("https://gitlab.example.com/g/sub/repo.git")).toEqual({
      kind: "gitlab",
      host: "gitlab.example.com",
      path: "g/sub/repo",
    });
    expect(parseRemoteUrl("ssh://git@gitlab.corp:2222/g/repo.git").kind).toBe("gitlab");
    expect(parseRemoteUrl("https://git.corp/x/y").kind).toBe("unknown");
  });
});

describe("detectProject", () => {
  it("node + pnpm 项目：命令、安装、服务、迁移、网页界面、提交语言", () => {
    const f = detectProject(nodeRepo());
    expect(f).toMatchObject({
      name: "shop",
      language: "node",
      packageManager: "pnpm",
      packageManagerSpec: "pnpm@10.4.1",
      install: "pnpm install --frozen-lockfile",
      commands: { typecheck: "pnpm typecheck", lint: "pnpm lint", test: "pnpm test", testFile: "npx vitest run <file>" },
      forge: { kind: "github", path: "acme/shop" },
      baseBranch: "main",
      services: ["postgres", "redis"],
      migrations: { tool: "drizzle-kit", dir: "drizzle" },
      webUi: true,
      commitLanguage: "zh",
      testDirs: ["test"],
    });
    expect(f.topDirs).toEqual(["app", "deploy", "drizzle", "test"]);
    expect(f.docs).toContain("CLAUDE.md");
  });

  it("扫 env 文件里指向本机的变量：多个库、各种中间件都算，数据库类的要加后缀，其他变量不碰", () => {
    const root = nodeRepo();
    writeFileSync(
      join(root, ".env.example"),
      [
        "DATABASE_URL=postgres://u:p@localhost:5432/app",
        "ANALYTICS_DATABASE_URL=postgresql+asyncpg://u:p@127.0.0.1:5433/analytics",
        "MONGO_URL=mongodb://localhost:27017/crm",
        "REDIS_URL=redis://localhost:6379/0",
        "KAFKA_BROKERS=localhost:9092",
        "S3_ENDPOINT=http://localhost:9000",
        "REPORT_DB_HOST=localhost",
        "REPORT_DB_NAME=report",
        "REDIS_DB=0",
        "STRIPE_KEY=sk_test",
        "",
      ].join("\n"),
    );
    writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/app\nES_URL=http://localhost:9200\n");
    const f = detectProject(root);
    const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
    expect([...f.serviceEnv].sort(byKey)).toEqual([
      { key: "DATABASE_URL", perTicketDb: true, kind: "postgres" },
      { key: "ANALYTICS_DATABASE_URL", perTicketDb: true, kind: "postgres" },
      { key: "MONGO_URL", perTicketDb: true },
      { key: "REDIS_URL", perTicketDb: false, kind: "redis" },
      { key: "KAFKA_BROKERS", perTicketDb: false },
      { key: "S3_ENDPOINT", perTicketDb: false },
      { key: "REPORT_DB_HOST", perTicketDb: false },
      { key: "REPORT_DB_NAME", perTicketDb: true },
      { key: "ES_URL", perTicketDb: false },
    ].sort(byKey));
    expect(f.serviceEnvFrom).toEqual([".env.example", ".env"]);
    expect(detectProject(nodeRepo())).toMatchObject({ serviceEnv: [], serviceEnvFrom: [] });
  });

  it("pagePaths 按前端框架给默认值；没有网页界面的项目为空", () => {
    const withDeps = (deps: Record<string, string>) => {
      const root = nodeRepo();
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "shop", dependencies: deps }));
      return detectProject(root).pagePaths;
    };
    expect(withDeps({ react: "19", next: "15" })).toEqual(["^(app|pages|components|src/(app|pages|components))/"]);
    expect(withDeps({ react: "19", "@remix-run/node": "2" })).toEqual(["^app/(routes|components)/"]);
    expect(withDeps({ react: "19", "react-router": "7" })).toEqual(["^app/(routes|components)/"]);
    expect(withDeps({ vue: "3", nuxt: "3" })).toEqual(["^(pages|components|layouts)/|^src/(pages|components|views)/"]);
    expect(withDeps({ vue: "3" })).toEqual(["^(pages|components|layouts)/|^src/(pages|components|views)/"]);
    expect(withDeps({ svelte: "5", "@sveltejs/kit": "2" })).toEqual(["^src/(routes|lib)/"]);
    expect(withDeps({ svelte: "5" })).toEqual(["^src/(routes|lib)/"]);
    expect(withDeps({ astro: "5" })).toEqual(["^src/(pages|components|layouts)/"]);
    expect(withDeps({ react: "19" })).toEqual(["^src/.*\\.(tsx|jsx|vue|svelte|css)$"]);
    expect(withDeps({ express: "5" })).toEqual([]);
    expect(detectProject(pythonRepo()).pagePaths).toEqual([]);
  });

  it("探测 Playwright：package.json 的 test:e2e / e2e script 优先；只有 playwright.config 时按包管理器给命令；没探测到就没有 e2e", () => {
    const e2e = (pkg: Record<string, unknown>, files: Record<string, string> = {}, remove: string[] = []) => {
      const root = nodeRepo();
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "shop", dependencies: { react: "19" }, ...pkg }));
      for (const f of remove) rmSync(join(root, f));
      for (const [f, s] of Object.entries(files)) writeFileSync(join(root, f), s);
      return detectProject(root).commands.e2e;
    };
    // script 优先：test:e2e 排在 e2e 前，有 playwright.config 也不抢
    expect(e2e({ packageManager: "pnpm@10.4.1", scripts: { "test:e2e": "playwright test", e2e: "wrong" } }, { "playwright.config.ts": "" })).toBe("pnpm test:e2e");
    expect(e2e({ packageManager: "pnpm@10.4.1", scripts: { e2e: "wright" } })).toBe("pnpm e2e");
    // 没有 script、根目录有 playwright.config.{ts,js,mjs,cjs}：npm 用 npx，pnpm / yarn 用 <pm> exec，bun 用 bunx
    expect(e2e({ packageManager: "npm@10" }, { "playwright.config.ts": "" }, ["pnpm-lock.yaml"])).toBe("npx playwright test");
    expect(e2e({}, { "playwright.config.mjs": "" })).toBe("pnpm exec playwright test");
    expect(e2e({ packageManager: "yarn@4" }, { "playwright.config.js": "" }, ["pnpm-lock.yaml"])).toBe("yarn exec playwright test");
    // bun 只按 bun.lock / bun.lockb 认，packageManager 字段不算
    expect(e2e({}, { "playwright.config.cjs": "", "bun.lock": "" }, ["pnpm-lock.yaml"])).toBe("bunx playwright test");
    // 没探测到 Playwright：没有 e2e 命令
    expect(e2e({ packageManager: "pnpm@10.4.1", scripts: { test: "vitest run" } })).toBeUndefined();
  });

  it("protectedPaths 按探测结果给：快照、Playwright 快照、CI workflow、迁移目录；都没有时为空", () => {
    const add = (root: string, files: Record<string, string>) => {
      for (const [f, s] of Object.entries(files)) {
        mkdirSync(join(root, f, ".."), { recursive: true });
        writeFileSync(join(root, f), s);
      }
      execFileSync("git", ["-C", root, "add", "-A"], { stdio: "ignore" });
      return detectProject(root).protectedPaths;
    };
    // nodeRepo 有 drizzle 迁移目录、有网页界面（react）：默认补 Playwright 基准截图目录
    expect(detectProject(nodeRepo()).protectedPaths).toEqual(["-snapshots/", "^drizzle/"]);
    expect(detectProject(pythonRepo()).protectedPaths).toEqual([]);
    expect(add(pythonRepo(), { ".github/workflows/ci.yml": "", "src/__snapshots__/a.test.ts.snap": "", "e2e/cart.spec.ts-snapshots/cart.png": "" })).toEqual([
      "(^|/)__snapshots__/",
      "\\.snap$",
      "-snapshots/",
      "^\\.github/workflows/",
    ]);
    // 只有 .snap 文件（不在 __snapshots__ 下）也算
    expect(add(pythonRepo(), { "tests/x.snap": "" })).toEqual(["(^|/)__snapshots__/", "\\.snap$"]);
    // 迁移目录按探测到的 dir 写成 ^<dir>/
    const root = pythonRepo();
    mkdirSync(join(root, "alembic/versions"), { recursive: true });
    expect(detectProject(root).protectedPaths).toEqual(["^alembic/versions/"]);
    const prisma = nodeRepo();
    writeFileSync(join(prisma, "package.json"), JSON.stringify({ name: "shop", dependencies: { prisma: "6" } }));
    mkdirSync(join(prisma, "prisma/migrations"), { recursive: true });
    expect(detectProject(prisma).protectedPaths).toEqual(["^prisma/migrations/"]);
    // 没有网页界面但探测到 Playwright（test:e2e script）：也默认补 -snapshots/，没有快照文件也补
    const api = nodeRepo();
    writeFileSync(join(api, "package.json"), JSON.stringify({ name: "shop", packageManager: "pnpm@10.4.1", scripts: { "test:e2e": "playwright test" } }));
    expect(detectProject(api).protectedPaths).toEqual(["-snapshots/"]);
    // 不是 git 仓库：快照查不了，不写；目录类的照常
    const plain = mkdtempSync(join(tmpdir(), "sc-plain-"));
    mkdirSync(join(plain, ".github/workflows"), { recursive: true });
    mkdirSync(join(plain, "src/__snapshots__"), { recursive: true });
    writeFileSync(join(plain, "src/__snapshots__/a.snap"), "");
    expect(detectProject(plain).protectedPaths).toEqual(["^\\.github/workflows/"]);
  });

  it("有 GLOSSARY.md 的仓库，文档列表里有它", () => {
    const root = nodeRepo();
    writeFileSync(join(root, "GLOSSARY.md"), "# 术语表\n");
    expect(detectProject(root).docs).toContain("GLOSSARY.md");
  });

  it("python + uv：mypy 配了 files 就不加 .，英文提交，没有服务和网页", () => {
    const f = detectProject(pythonRepo());
    expect(f).toMatchObject({
      language: "python",
      install: "uv sync",
      commands: { typecheck: "uv run mypy", lint: "uv run ruff check .", test: "uv run pytest" },
      services: [],
      webUi: false,
      commitLanguage: "en",
    });
    expect(detectProject(pythonRepo('[project]\nname = "x"\n[tool.ruff]\n[dependency-groups]\ndev = ["mypy"]\n')).commands.typecheck).toBe("uv run mypy .");
  });

  // 无锁 python（#463）：沙箱系统 Python 受 PEP 668 保护，改用镜像里的 uv 建虚拟环境，命令直接走 .venv/bin/。
  // Lockless python (#463): the sandbox's system python is PEP 668 protected, so build a virtualenv with the image's uv and run commands straight from .venv/bin/.
  it("python 无锁 + requirements.txt：install 用 uv 建虚拟环境，命令带 .venv/bin/ 前缀", () => {
    const root = pythonRepo('[project]\nname = "ledger"\n\n[tool.mypy]\nstrict = true\n\n[tool.ruff]\nline-length = 100\n');
    rmSync(join(root, "uv.lock"));
    writeFileSync(join(root, "requirements.txt"), "requests\n");
    const f = detectProject(root);
    expect(f).toMatchObject({
      install: "uv venv --allow-existing && uv pip install -r requirements.txt",
      commands: {
        typecheck: ".venv/bin/mypy .",
        lint: ".venv/bin/ruff check .",
        test: ".venv/bin/pytest",
        testFile: ".venv/bin/pytest <file>",
      },
    });
  });

  it("python 无锁 + pyproject 的 optional-dependencies 有 dev 组：install 用 -e \".[dev]\"，命令也带前缀", () => {
    const root = pythonRepo('[project]\nname = "ledger"\n\n[project.optional-dependencies]\ndev = ["pytest", "ruff", "mypy"]\n');
    rmSync(join(root, "uv.lock"));
    expect(detectProject(root)).toMatchObject({
      install: 'uv venv --allow-existing && uv pip install -e ".[dev]"',
      commands: { test: ".venv/bin/pytest", testFile: ".venv/bin/pytest <file>" },
    });
  });

  it("python 无锁 + pyproject 只有 [dependency-groups] 的 dev 组：install 追加 --group dev（#467）", () => {
    const root = pythonRepo('[project]\nname = "ledger"\n\n[dependency-groups]\ndev = ["pytest"]\n');
    rmSync(join(root, "uv.lock"));
    expect(detectProject(root).install).toBe("uv venv --allow-existing && uv pip install -e . --group dev");
  });

  it("python 无锁 + optional-dependencies 和 dependency-groups 都有 dev：两边都装（-e \".[dev]\" --group dev）", () => {
    const root = pythonRepo('[project]\nname = "ledger"\n\n[project.optional-dependencies]\ndev = ["pytest"]\n\n[dependency-groups]\ndev = ["ruff"]\n');
    rmSync(join(root, "uv.lock"));
    expect(detectProject(root).install).toBe('uv venv --allow-existing && uv pip install -e ".[dev]" --group dev');
  });

  it("python 无锁的 pyproject 没有 dev 组但有别的 extra：不算", () => {
    const root = pythonRepo('[project]\nname = "ledger"\n\n[project.optional-dependencies]\ntest = ["pytest"]\n');
    rmSync(join(root, "uv.lock"));
    expect(detectProject(root).install).toBe("uv venv --allow-existing && uv pip install -e .");
  });
});

describe("提交语言：提交太少时的推断", () => {
  const zhReadme = `# 账本\n\n${"这是一个记账工具，给小团队记录日常开支并按月出报表。".repeat(10)}\n`;
  const commitMany = (root: string, n: number) => {
    for (let i = 0; i < n; i++)
      execFileSync("git", ["-C", root, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", `Add feature ${i}`], { stdio: "ignore" });
  };

  it("提交少于 5 条、文档是中文：按文档定为中文，草稿注明是推断的", () => {
    const root = pythonRepo();
    writeFileSync(join(root, "README.md"), zhReadme);
    const f = detectProject(root);
    expect(f).toMatchObject({ commitLanguage: "zh", commitLanguageBasis: "docs" });
    const commit = parseProjectDoc(projectDocDraft(f, "zh")).commit;
    expect(commit).toContain("中文");
    expect(commit).toContain("只有 1 条");
    expect(commit).toContain("项目文档");
    const en = projectDocDraft(f, "en");
    expect(en).not.toMatch(/[一-鿿]/);
    expect(parseProjectDoc(en).commit).toContain("only 1 commit; the commit language was inferred from the project docs");
  });

  it("提交少于 5 条、文档文字不够：仍按那几条提交，标为 few-commits", () => {
    const f = detectProject(nodeRepo());
    expect(f).toMatchObject({ commitLanguage: "zh", commitLanguageBasis: "few-commits" });
    expect(parseProjectDoc(projectDocDraft(f, "zh")).commit).toContain("可能不准");
    // 一条提交都没有：不说「按这几条推断」 / No commits at all: don't claim it was inferred from them
    const none = { ...f, recentCommits: [], commitLanguage: "en" as const };
    expect(parseProjectDoc(projectDocDraft(none, "zh")).commit).toContain("还没有提交，提交语言没法判断");
    expect(parseProjectDoc(projectDocDraft(none, "en")).commit).toContain("There are no commits yet, so the commit language couldn't be judged");
  });

  it("提交 ≥5 条：照旧按提交判断，草稿里没有推断说明", () => {
    const root = pythonRepo();
    writeFileSync(join(root, "README.md"), zhReadme);
    commitMany(root, 4);
    const f = detectProject(root);
    expect(f).toMatchObject({ commitLanguage: "en", commitLanguageBasis: "commits" });
    expect(parseProjectDoc(projectDocDraft(f, "zh")).commit).not.toContain("推断");
    // 提交够多时 --lang 不改提交语言 / With enough commits --lang doesn't change the commit language
    expect(applyLangArg(f, "zh")).toMatchObject({ commitLanguage: "en", commitLanguageBasis: "commits" });
  });

  it("--lang 在提交不足时优先：basis 改成 lang，草稿跟着 --lang", () => {
    const root = pythonRepo();
    writeFileSync(join(root, "README.md"), zhReadme);
    const f = applyLangArg(detectProject(root), "en");
    expect(f).toMatchObject({ commitLanguage: "en", commitLanguageBasis: "lang" });
    const commit = parseProjectDoc(projectDocDraft(f, "en")).commit;
    expect(commit).toContain("English");
    expect(commit).toContain("inferred from `--lang`");
    expect(applyLangArg(detectProject(root), undefined)).toMatchObject({ commitLanguage: "zh", commitLanguageBasis: "docs" });
  });
});

describe("PROJECT.md 草稿的测试命令安静写法（#794）", () => {
  it("node（vitest）：「跑单个测试文件」带上 --reporter=dot，中英文草稿一样", () => {
    const f = detectProject(nodeRepo());
    expect(f.commands.testFile).toBe("npx vitest run <file>");
    for (const lang of ["zh", "en"] as const) {
      const draft = projectDocDraft(f, lang);
      expect(draft).toContain("`npx vitest run <file> --reporter=dot`");
      expect(draft).not.toContain("`npx vitest run <file>`");
    }
    expect(parseProjectDoc(projectDocDraft(f, "zh")).commands).toContain("`pnpm typecheck`");
  });

  it("python（pytest）：带上 -q --tb=line", () => {
    const draft = projectDocDraft(detectProject(pythonRepo()), "zh");
    expect(draft).toContain("`uv run pytest <file> -q --tb=line`");
  });

  it("detect 的探测结果不改（直接进门槛），草稿才改", () => {
    expect(detectProject(nodeRepo()).commands).toEqual({
      typecheck: "pnpm typecheck",
      lint: "pnpm lint",
      test: "pnpm test",
      testFile: "npx vitest run <file>",
      format: undefined,
      e2e: undefined,
    });
  });
});

describe("models.json 模板的 phases（#905）", () => {
  it("模板 phases 键集合与 PHASES 完全一致（顺序也锁住）：后加阶段不漏模板", () => {
    const template = JSON.parse(readFileSync(new URL("../templates/.sandcastle/models.json", import.meta.url), "utf8")) as { phases: Record<string, string[]> };
    expect(Object.keys(template.phases)).toEqual([...PHASES]);
  });
});

describe("installFiles", () => {
  it("生成的配置能被流水线加载，PROJECT.md 草稿能通过校验；再跑一次什么都不覆盖", async () => {
    const root = nodeRepo();
    const f = detectProject(root);
    const first = installFiles(root, f);
    expect(first.every((o) => o.status === "written")).toBe(true);

    const project = await loadProject(join(root, ".sandcastle"));
    expect(project.install.onSandboxReady).toBe(f.install);
    expect(project.gate.script({ baseRef: "origin/main" })).toBe("pnpm typecheck && pnpm lint && pnpm test");
    expect(project.gate.testFile.test("test/a.test.ts")).toBe(true);
    // 探测到 postgres + redis：从项目根 .env 读连接串，换成容器能访问的主机，库名加 _i<runId>；没有 .env 时只有 runId
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      expect(project.isolation.env("12")).toEqual({ SANDCASTLE_RUN_ID: "12" });
      writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/app\nREDIS_URL=redis://127.0.0.1:6379\n");
      expect(project.isolation.env("12")).toEqual({
        SANDCASTLE_RUN_ID: "12",
        DATABASE_URL: "postgres://u:p@host.containers.internal:5432/app_i12",
        REDIS_URL: "redis://host.containers.internal:6379",
      });
    } finally {
      cwd.mockRestore();
    }
    // 新项目试跑期：只开 PR 不合并、一次一张（docs/onboarding-checklist.md）
    expect(project).toMatchObject({ autoMerge: false, maxParallel: 1, language: f.commitLanguage });
    // S05d5e（#312）：gate 空清单（A1，#256）之外，onboard 再 deny 掉 review / re-review 的 forge token（#268 决定 3-a）
    // S05d5e (#312): besides the empty gate list (A1, #256), onboard also denies the forge token to review / re-review (#268 decision 3-a)
    expect(project.runPolicy.credentials?.allow).toEqual({ gate: [] });
    expect(project.runPolicy.credentials?.deny).toEqual({ review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] });
    // #408（#375 子议题）：沙箱默认收紧——mounts 总是 minimal；nodeRepo 有 compose 服务（keys 非空），network 留 default
    // #408 (child of #375): the sandbox is tightened by default — mounts always minimal; nodeRepo has compose services (keys non-empty), so network stays default
    expect(project.runPolicy.mounts?.mode).toBe("minimal");
    expect(project.runPolicy.network?.mode).toBe("default");
    const reports = checkCapabilities(project.runPolicy, { customSandbox: false, agentIdleTimeoutS: project.agentIdleTimeoutS });
    expect(reports.every((r) => r.status === "implemented")).toBe(true);
    expect(reports.some((r) => r.status === "unsupported" || r.status === "unverified")).toBe(false);
    const byPhase = phaseCredentials(project.runPolicy, credentialUniverse(project.forge.tokenEnv, [project.notify.env])).byPhase;
    expect(byPhase.gate).not.toContain("GH_TOKEN");
    expect(byPhase.review).not.toContain("GH_TOKEN");
    expect(byPhase["re-review"]).not.toContain("GH_TOKEN");

    expect(JSON.parse(readFileSync(join(root, ".sandcastle/package.json"), "utf8"))).toEqual({ type: "module" });

    const doc = parseProjectDoc(readFileSync(join(root, ".sandcastle/PROJECT.md"), "utf8"));
    expect(doc.commands).toContain("`pnpm typecheck`");
    expect(doc.conflicts).toContain("drizzle-kit");
    expect(doc.commit).toContain("中文");

    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const second = installFiles(root, f);
    expect(second.filter((o) => o.status === "written")).toEqual([]);
    expect(readFileSync(join(root, ".sandcastle/PROJECT.md"), "utf8")).toBe("人改过");
  });

  it("GitHub 远端：.env.example 写明 classic token 的适用场景（个人账号下的仓库）", () => {
    const root = nodeRepo();
    const f = detectProject(root);
    expect(f.forge.kind).toBe("github");
    installFiles(root, f);
    const env = readFileSync(join(root, ".sandcastle/.env.example"), "utf8");
    expect(env).toContain("classic");
    expect(env).toContain("repo");
  });

  it("远端是 GitLab：配置加载后 forge 是 gitlabForge，.env.example 换成 GITLAB_TOKEN 的说明", async () => {
    const root = nodeRepo();
    execFileSync("git", ["-C", root, "remote", "set-url", "origin", "git@gitlab.com:acme/shop.git"]);
    const f = detectProject(root);
    expect(f.forge.kind).toBe("gitlab");
    installFiles(root, f);
    const project = await loadProject(join(root, ".sandcastle"));
    expect(project.forge.name).toBe("gitlab");
    // deny 里的键名按 forge 取：GitLab 上 review / re-review 拿不到 GITLAB_TOKEN
    // The deny key name follows the forge: on GitLab review / re-review get no GITLAB_TOKEN
    const byPhase = phaseCredentials(project.runPolicy, credentialUniverse(project.forge.tokenEnv, [project.notify.env])).byPhase;
    expect(byPhase.review).not.toContain("GITLAB_TOKEN");
    expect(byPhase["re-review"]).not.toContain("GITLAB_TOKEN");
    const env = readFileSync(join(root, ".sandcastle/.env.example"), "utf8");
    expect(env).toContain("GITLAB_TOKEN=");
    expect(env).toContain("api");
    expect(env).toContain("Developer");
    expect(env).toContain("glab auth login --hostname");
    expect(env).not.toContain("GH_TOKEN=");
    // classic token 只对 GitHub 的 fine-grained 限制有意义，GitLab 的说明里不该出现
    // The classic-token note only makes sense for GitHub's fine-grained limits; it must not survive into the GitLab instructions
    expect(env).not.toContain("classic");
  });

  it("没有宿主机服务：默认 minimal + internal，checkCapabilities 全部已实施，doctor 的挂载 / 网络两节没有 ⚠", async () => {
    // pythonRepo 没有 compose 服务：keys 为空，网络可以默认 internal（#408，#375 子议题）
    // pythonRepo has no compose services: keys is empty, so the network can default to internal (#408, child of #375)
    const root = pythonRepo();
    const f = detectProject(root);
    expect(f.services).toEqual([]);
    installFiles(root, f);
    const project = await loadProject(join(root, ".sandcastle"));
    expect(project.runPolicy.mounts?.mode).toBe("minimal");
    expect(project.runPolicy.network?.mode).toBe("internal");
    // 默认 Podman 上没有不支持 / 未验证项（照 doctor.test.ts 的断言方式，纯函数，不起 podman）
    // No unsupported / unverified items on the default Podman (asserted like doctor.test.ts, pure functions, no podman)
    const reports = checkCapabilities(project.runPolicy, { customSandbox: false, agentIdleTimeoutS: project.agentIdleTimeoutS });
    expect(reports.every((r) => r.status === "implemented")).toBe(true);
    expect(reports.some((r) => r.status === "unsupported" || r.status === "unverified")).toBe(false);
    // 挂载：minimal 下 mountRisks 没有高风险；网络：internal 时 networkScope 不带 ⚠
    // Mounts: no high risks under minimal; network: networkScope carries no ⚠ when internal
    for (const s of stageMounts(root, "minimal", () => true)) {
      expect(s.risks.some((r) => r.level === "high")).toBe(false);
    }
    expect(networkScope("internal", []).high).toBe(false);
  });

  it("无锁 python 项目的 .gitignore 含 .venv/，uv 项目不含（#463）", () => {
    // 无锁：install 含 uv venv，项目根会建 .venv，agent 的 git add -A 不能带它进提交
    // Lockless: install contains uv venv, so .venv appears at the root and the agent's git add -A must not commit it
    const root = pythonRepo();
    rmSync(join(root, "uv.lock"));
    installFiles(root, detectProject(root));
    expect(readFileSync(join(root, ".gitignore"), "utf8").split("\n")).toContain(".venv/");
    // 有 uv.lock：不建虚拟环境，不该多这一行
    // With uv.lock: no virtualenv, the line must not appear
    const locked = pythonRepo();
    installFiles(locked, detectProject(locked));
    expect(readFileSync(join(locked, ".gitignore"), "utf8")).not.toContain(".venv/");
  });

  it("无锁 python 项目 .gitignore 已有 .venv：仍补上工作区忽略行，.venv 不重复（#463）", () => {
    // .venv 已在时 mergeIgnore 返回 undefined，不能连带丢掉 mergeGitignore 刚补的工作区行
    // With .venv already present mergeIgnore returns undefined; that must not drop the workspace lines mergeGitignore just added
    const root = pythonRepo();
    rmSync(join(root, "uv.lock"));
    writeFileSync(join(root, ".gitignore"), ".venv\n__pycache__/\n");
    const out = installFiles(root, detectProject(root));
    const lines = readFileSync(join(root, ".gitignore"), "utf8").split("\n");
    expect(lines).toEqual(expect.arrayContaining([".pr-notes/", ".browser-check/", ".playwright-cli/", ".sandcastle-handoff.md"]));
    expect(lines.filter((l) => l === ".venv" || l === ".venv/")).toEqual([".venv"]);
    expect(out.find((o) => o.file === ".gitignore")?.status).toBe("updated");
  });
});

describe("configSource", () => {
  it("没探测到服务：import 行和 isolation 区块不变，不读宿主机 .env", () => {
    const src = configSource({ ...detectProject(nodeRepo()), services: [] }, "sandpipe");
    expect(src).toContain('import { defineProject } from "sandpipe";');
    expect(src).not.toContain("readHostEnv");
    expect(src).toContain(
      [
        "  isolation: {",
        "    env: (runId) => ({",
        "      // 测试依赖外部服务（数据库、缓存、对象存储）时，在这里给每个议题独立的库名 / 前缀（加 runId）。",
        "      SANDCASTLE_RUN_ID: runId,",
        "    }),",
        "    // cleanup: async (runId) => { /* 关沙箱后删掉这个议题的测试库 */ },",
        "  },",
      ].join("\n"),
    );
  });

  it('默认写 runPolicy: { mode: "enforce", mounts: { mode: "minimal" }, network: { mode: "internal" }, credentials: { allow: { gate: [] }, deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } } }（中英注释），不预填限额', () => {
    const src = configSource({ ...detectProject(nodeRepo()), services: [] }, "sandpipe");
    // gate 空清单（A1，#256）之外再 deny 掉 review / re-review 的 GH_TOKEN（#268 决定 3-a）：review / re-review 拿不到 forge token
    // Besides the empty gate list (A1, #256), review / re-review's GH_TOKEN is also denied (#268 decision 3-a): review / re-review get no forge token
    // #408（#375 子议题）：没有宿主机服务时沙箱默认收紧——mounts minimal + network internal（#375 评论里人的决定）
    // #408 (child of #375): with no host services the sandbox is tightened by default — mounts minimal + network internal (the human's decision in #375's comments)
    expect(src).toContain(
      [
        "  runPolicy: {",
        "    // 限制模式：配了的运行策略落实不了就拒绝启动；删掉这行即兼容模式",
        '    mode: "enforce",',
        "    // 挂载收窄：宿主 .git 只读（只放开提交要写的部分），prep 看不到 .env；删掉这行回到现在的挂载",
        '    mounts: { mode: "minimal" },',
        "    // 内网隔离：只经出口代理访问白名单域名（模型 API、forge、常见包仓库），宿主机上的服务连不上；删掉这行回到现在的网络",
        '    network: { mode: "internal" },',
        `    // 阶段凭据允许清单：写了的阶段只拿列出的键，没写的阶段照旧拿全集。这里只写 gate（门槛、rebase 后的 typecheck 和 main 兜底检查都算）：它只跑 shell 命令，拿不到 GH_TOKEN，也拿不到 .sandcastle/.env 里的其他键，测试要用的键得自己加进清单；install 只拿所有阶段都允许的键，这时拿不到 .env 的键（比如私有包源的 token）。自定义 sandbox 下这一项是「未验证」，enforce 会拒绝启动。`,
        `    // 阶段凭据拒绝清单：deny 里写了的阶段从本该拿到的键里再去掉列出的键。review / re-review 用不到 GH_TOKEN——议题正文、评论和 PR 意见由编排器在宿主机读好注入，代拍板评论由编排器代发，push 由宿主机做；删掉 deny 即回滚。`,
        `    credentials: { allow: { gate: [] }, deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } },`,
        "  },",
      ].join("\n"),
    );
    expect(src).not.toContain("GITLAB_TOKEN");
    expect(src).not.toContain("memoryMb");
    expect(src).not.toContain("resources:");
  });

  it("有宿主机服务（生成了 toContainerHost）：mounts 仍 minimal，network 留 default 并用中英注释写明原因和改法", () => {
    const root = nodeRepo();
    writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/app\n");
    const src = configSource(detectProject(root), "sandpipe");
    expect(src).toContain("toContainerHost");
    expect(src).toContain('mounts: { mode: "minimal" }');
    expect(src).toContain('network: { mode: "default" }');
    expect(src).not.toContain('network: { mode: "internal" }');
    // internal 网络下连不上宿主机上的服务（#375 里 agent 代拍板的例外）：注释要说清为什么没开、怎么改
    // Host services are unreachable under the internal network (the exception the agent decided in #375): the note must say why it's off and how to change it
    expect(src).toContain("网络暂留 default：这个项目要从宿主机 .env 读服务地址（isolation 里生成了 toContainerHost），internal 网络下宿主机上的服务连不上、第一个议题会跑不通。改用 isolation.services 声明测试服务后，把这行改成 { mode: \"internal\" }");
    expect(configSource(detectProject(root), "sandpipe", "en")).toContain("The network stays default for now: this project reads service addresses from the host's .env (toContainerHost is generated in isolation), and under the internal network services on the host are unreachable, so the first ticket would fail. Declare the test services with isolation.services, then change this line to { mode: \"internal\" }");
  });

  it("远端是 GitLab：清单注释里的 token 键名是 GITLAB_TOKEN", () => {
    const gitlab = { kind: "gitlab", host: "gitlab.com", path: "acme/shop" } as const;
    const src = configSource({ ...detectProject(nodeRepo()), services: [], forge: gitlab }, "sandpipe");
    expect(src).toContain("也拿不到 .sandcastle/.env 里的其他键");
    expect(src).toContain("拿不到 GITLAB_TOKEN");
    expect(src).not.toContain("gets no GITLAB_TOKEN"); // 配置注释只用项目语言（#388），zh 项目没有英文注释行
    expect(src).toContain('deny: { review: ["GITLAB_TOKEN"], "re-review": ["GITLAB_TOKEN"] }');
    expect(src).not.toContain("GH_TOKEN");
  });

  it("远端是 GitLab：import 行带 gitlabForge，forge 是真正生效的一行代码、不再有「还没做」", () => {
    const gitlab = { kind: "gitlab", host: "gitlab.com", path: "acme/shop" } as const;
    const src = configSource({ ...detectProject(nodeRepo()), services: [], forge: gitlab }, "sandpipe");
    expect(src).toContain('import { defineProject, gitlabForge } from "sandpipe";');
    // 探测到服务时 import 行更长，gitlabForge 一样要在——漏了生成的配置加载会失败
    // With services detected the import line is longer; gitlabForge must be there too — missing it breaks loading the generated config
    expect(configSource({ ...detectProject(nodeRepo()), services: ["postgres"], forge: gitlab }, "sandpipe")).toContain(
      'import { defineProject, gitlabForge, readHostEnv, toContainerHost, withDbSuffix } from "sandpipe";',
    );
    expect(src).toContain("\n  forge: gitlabForge(),\n");
    expect(src).not.toContain("还没做");
    expect(src).not.toContain("isn't done");
  });

  it("env 文件里没扫到：按服务猜键名，惯例键名撞了改用 <服务>_URL，不丢服务；只给数据库加后缀", () => {
    const src = configSource({ ...detectProject(nodeRepo()), services: ["postgres", "mysql", "redis"] }, "sandpipe");
    expect(src).toContain('import { defineProject, readHostEnv, toContainerHost, withDbSuffix } from "sandpipe";');
    expect(src).toContain("if (host.DATABASE_URL) env.DATABASE_URL = withDbSuffix(toContainerHost(host.DATABASE_URL), suffix);");
    expect(src).toContain("if (host.MYSQL_URL) env.MYSQL_URL = withDbSuffix(toContainerHost(host.MYSQL_URL), suffix);");
    expect(src).toContain("if (host.REDIS_URL) env.REDIS_URL = toContainerHost(host.REDIS_URL);");
    expect(src).toContain("runHostScript");
  });

  it("有网页界面：写 browser.pagePaths，加载后是能匹配页面文件的正则；没有网页界面不写", async () => {
    const root = nodeRepo(); // 依赖有 react、没有更具体的框架：走 src/ 下 tsx 等的兜底
    const f = detectProject(root);
    const src = configSource(f, "sandpipe");
    expect(src).toContain("  browser: { pagePaths: [/^src\\/.*\\.(tsx|jsx|vue|svelte|css)$/] },");
    expect(src).toContain("// 页面文件的路径");
    expect(src).not.toContain("// Page file paths");
    installFiles(root, f);
    const project = await loadProject(join(root, ".sandcastle"));
    expect(project.browser.pagePaths).toHaveLength(1);
    expect(project.browser.pagePaths[0]).toBeInstanceOf(RegExp);
    expect(project.browser.pagePaths[0].test("src/ui/Cart.tsx")).toBe(true);
    expect(project.browser.pagePaths[0].test("src/db/cart.ts")).toBe(false);
    const nextSrc = configSource({ ...f, pagePaths: ["^(app|pages|components|src/(app|pages|components))/"] }, "sandpipe");
    expect(nextSrc).toContain("pagePaths: [/^(app|pages|components|src\\/(app|pages|components))\\//]");
    expect(configSource(detectProject(pythonRepo()), "sandpipe")).not.toContain("pagePaths");
  });

  it("探测到 e2e：gate.script 末尾接 e2e 命令，加载后照常能跑；没探测到时门槛不变", async () => {
    const withE2e = () => {
      const root = nodeRepo();
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "shop",
          packageManager: "pnpm@10.4.1+sha512.abc",
          scripts: { typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run", "test:e2e": "playwright test" },
          dependencies: { react: "19", "drizzle-orm": "1" },
          devDependencies: { vitest: "3", "drizzle-kit": "1", typescript: "5" },
        }),
      );
      return root;
    };
    const root = withE2e();
    const f = detectProject(root);
    expect(configSource(f, "sandpipe")).toContain(`script: () => "pnpm typecheck && pnpm lint && pnpm test && pnpm test:e2e",`);
    installFiles(root, f);
    const project = await loadProject(join(root, ".sandcastle"));
    expect(project.gate.script({ baseRef: "origin/main" })).toBe("pnpm typecheck && pnpm lint && pnpm test && pnpm test:e2e");
    expect(project.gate.typecheck).toBe("pnpm typecheck"); // e2e 不进 typecheck（只在 rebase 留 PR 时跑）
    // 没探测到 e2e：门槛和现在一样，末尾没有 e2e
    const src = configSource(detectProject(nodeRepo()), "sandpipe");
    expect(src).toContain(`script: () => "pnpm typecheck && pnpm lint && pnpm test",`);
    expect(src).not.toContain("playwright");
  });

  it("探测到受保护路径：写 protectedPaths，加载后的正则能匹配对应文件；为空不写", async () => {
    const root = nodeRepo();
    const f = { ...detectProject(root), protectedPaths: ["(^|/)__snapshots__/", "\\.snap$", "-snapshots/", "^\\.github/workflows/", "^drizzle/"] };
    const src = configSource(f, "sandpipe");
    expect(src).toContain("  protectedPaths: [/(^|\\/)__snapshots__\\//, /\\.snap$/, /-snapshots\\//, /^\\.github\\/workflows\\//, /^drizzle\\//],");
    expect(src).toContain("// 受保护路径");
    expect(src).not.toContain("// Protected paths");
    installFiles(root, f);
    const project = await loadProject(join(root, ".sandcastle"));
    const hit = (file: string) => project.protectedPaths.some((re) => re.test(file));
    expect(project.protectedPaths).toHaveLength(5);
    for (const file of ["src/__snapshots__/a.test.ts.snap", "__snapshots__/x", "tests/x.snap", "e2e/cart.spec.ts-snapshots/cart.png", ".github/workflows/ci.yml", "drizzle/0001_x/migration.sql"])
      expect(hit(file), file).toBe(true);
    for (const file of ["src/cart.ts", "github/workflows/x.yml", "src/drizzle/x.ts", "snapshots/a.txt"]) expect(hit(file), file).toBe(false);
    expect(configSource(detectProject(pythonRepo()), "sandpipe")).not.toContain("protectedPaths");
  });

  it("env 文件里有多个库和中间件：生成的配置逐个换主机，数据库各自加 _i<runId>", async () => {
    const root = nodeRepo();
    writeFileSync(
      join(root, ".env.example"),
      "DATABASE_URL=postgres://u:p@localhost:5432/app\nANALYTICS_DB_URL=mysql://u:p@localhost:3306/stats\nKAFKA_BROKERS=localhost:9092\nSTRIPE_KEY=x\n",
    );
    const f = detectProject(root);
    const src = configSource(f, "sandpipe");
    expect(src).toContain(".env.example");
    expect(src).not.toContain("REDIS_URL");
    installFiles(root, f);
    const project = await loadProject(join(root, ".sandcastle"));
    writeFileSync(
      join(root, ".env"),
      "DATABASE_URL=postgres://u:p@localhost:5432/app\nANALYTICS_DB_URL=mysql://u:p@127.0.0.1:3306/stats\nKAFKA_BROKERS=localhost:9092\nSTRIPE_KEY=x\n",
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      expect(project.isolation.env("7")).toEqual({
        SANDCASTLE_RUN_ID: "7",
        DATABASE_URL: "postgres://u:p@host.containers.internal:5432/app_i7",
        ANALYTICS_DB_URL: "mysql://u:p@host.containers.internal:3306/stats_i7",
        KAFKA_BROKERS: "host.containers.internal:9092",
      });
    } finally {
      cwd.mockRestore();
    }
  });
});

const overwrite = async () => "overwrite" as const;

// internalNetworkHint（#413 决定 B）：有宿主机服务的项目改 internal 的下一步——可直接粘贴、能通过 resolveServices 校验的
// isolation.services 片段，映射不了的键写明只能留 default。
// internalNetworkHint (#413 decision B): the switch-to-internal next step for projects with host services — a
// paste-ready isolation.services snippet that passes resolveServices, with unmappable keys named as stuck on default.
describe("internalNetworkHint", () => {
  const factsWith = (serviceEnv: ServiceEnvKey[]): ProjectFacts => ({ ...detectProject(nodeRepo()), serviceEnv });

  /** 从提示文本里抠出 services 片段，解析成 resolveServices 能吃的对象。 / Carves the services snippet out of the hint text into an object resolveServices can take. */
  const snippetOf = (hint: string[]) => {
    const m = hint.join("\n").match(/services: \{([\s\S]*?)\n\s*\},/);
    return Object.fromEntries(
      [...(m?.[1] ?? "").matchAll(/(\w+): \{ ([^}]*)\}/g)].map(([, name, body]) => [
        name,
        Object.fromEntries([...body.matchAll(/(\w+): "([^"]*)"/g)].map(([, k, v]) => [k, v])),
      ]),
    );
  };

  it("只有 postgres / redis：给出片段（envKey 用扫到的键名），能通过 resolveServices 校验", () => {
    const hint = internalNetworkHint(
      factsWith([
        { key: "DATABASE_URL", perTicketDb: true, kind: "postgres" },
        { key: "REDIS_URL", perTicketDb: false, kind: "redis" },
      ]),
    );
    expect(hint.length).toBeGreaterThan(0);
    expect(resolveServices(snippetOf(hint), { custom: false, ecs: false })).toEqual({
      postgres: { image: "docker.io/library/postgres:17-alpine", mode: "perTicket", envKey: "DATABASE_URL" },
      redis: { image: "docker.io/library/redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
    });
    expect(hint.join("\n")).toContain('network 那行改成 { mode: "internal" }');
    expect(hint.join("\n")).not.toContain("映射不了");
  });

  it("混了映射不了的键：每种服务只取第一个键，多出来的键和没 kind 的键列成映射不了、写明只能留 default", () => {
    const text = internalNetworkHint(
      factsWith([
        { key: "DATABASE_URL", perTicketDb: true, kind: "postgres" },
        { key: "ANALYTICS_DATABASE_URL", perTicketDb: true, kind: "postgres" },
        { key: "MONGO_URL", perTicketDb: true },
        { key: "REPORT_DB_NAME", perTicketDb: true },
      ]),
    ).join("\n");
    expect(text).toContain('postgres: { mode: "perTicket", envKey: "DATABASE_URL" }');
    expect(text).not.toContain("redis: {");
    expect(text).toContain("映射不了的键：ANALYTICS_DATABASE_URL、MONGO_URL、REPORT_DB_NAME");
    expect(text).toContain("只能留 default");
  });

  it("只有映射不了的键：不给 services 片段、不让改 internal，只说网络只能留 default", () => {
    const text = internalNetworkHint(factsWith([{ key: "MONGO_URL", perTicketDb: true }])).join("\n");
    expect(text).not.toContain("services: {");
    expect(text).not.toContain('{ mode: "internal" }');
    expect(text).toContain("MONGO_URL");
    expect(text).toContain("只能留 default");
  });

  it("能映射的和映射不了的混在一起：只让把换成 services 的键从 toContainerHost 那段去掉，network 留 default", () => {
    const text = internalNetworkHint(
      factsWith([
        { key: "DATABASE_URL", perTicketDb: true, kind: "postgres" },
        { key: "MONGO_URL", perTicketDb: true },
      ]),
    ).join("\n");
    expect(text).toContain('postgres: { mode: "perTicket", envKey: "DATABASE_URL" }');
    expect(text).not.toContain('network 那行改成 { mode: "internal" }');
    expect(text).not.toContain("就能把 network 改成 internal");
    expect(text).toContain("只把 DATABASE_URL 从");
    expect(text).toContain("network 留 default");
  });

  it("env 没扫到但 compose 有服务：hostServiceKeys 按猜的键名出提示", () => {
    const f = detectProject(nodeRepo()); // compose 里有 postgres、redis，没写 .env / compose has postgres and redis, no .env written
    expect(hostServiceKeys(f).map((k) => k.key)).toEqual(["DATABASE_URL", "REDIS_URL"]);
    const text = internalNetworkHint(f).join("\n");
    expect(text).toContain('postgres: { mode: "perTicket", envKey: "DATABASE_URL" }');
    expect(text).toContain('redis: { envKey: "REDIS_URL" }');
  });

  it("没有宿主机服务：返回空，不出这段", () => {
    expect(internalNetworkHint({ ...detectProject(nodeRepo()), serviceEnv: [], services: [] })).toEqual([]);
  });

  it("英文文案", () => {
    try {
      setTermLanguage("en", {});
      const mappable = internalNetworkHint(factsWith([{ key: "DATABASE_URL", perTicketDb: true, kind: "postgres" }])).join("\n");
      expect(mappable).toContain("Declare the test services with isolation.services");
      expect(mappable).toContain('change the network line to { mode: "internal" }');
      expect(mappable).not.toContain("can't be mapped");
      const mixed = internalNetworkHint(factsWith([{ key: "DATABASE_URL", perTicketDb: true, kind: "postgres" }, { key: "MONGO_URL", perTicketDb: true }])).join("\n");
      expect(mixed).toContain("Keys that can't be mapped: MONGO_URL");
      expect(mixed).toContain("must stay default");
      expect(mixed).not.toContain('change the network line to { mode: "internal" }');
      expect(mixed).not.toContain("network can go internal");
      expect(mixed).toContain("remove only DATABASE_URL from");
      expect(mixed).toContain("network stays default");
      const unmappable = internalNetworkHint(factsWith([{ key: "MONGO_URL", perTicketDb: true }])).join("\n");
      expect(unmappable).not.toContain("services: {");
      expect(unmappable).not.toContain('{ mode: "internal" }');
      expect(unmappable).toContain("must stay default");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("updateClaudeFiles", () => {
  it("改过的 CLAUDE_FILES 按选择处理：选另存时不算改动、留下 .new；tsconfig 照旧直接刷新", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const skill = join(root, ".claude/skills/prep-ticket/SKILL.md");
    const original = readFileSync(skill, "utf8");
    writeFileSync(skill, "旧版");
    rmSync(join(root, ".sandcastle/tsconfig.json"));
    const asked: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      await updateClaudeFiles(root, async (file) => {
        asked.push(file);
        return "new";
      }),
    ).toEqual([".sandcastle/tsconfig.json"]);
    expect(warn.mock.calls.flat().join("\n")).toContain(".claude/skills/prep-ticket/SKILL.md.new");
    warn.mockRestore();
    expect(asked).toEqual([".claude/skills/prep-ticket/SKILL.md"]);
    expect(readFileSync(skill, "utf8")).toBe("旧版");
    expect(readFileSync(`${skill}.new`, "utf8")).toBe(original);
  });

  it("onboard 遇到已存在且不同的 CLAUDE_FILES 会询问；相同的不问；.sandcastle/ 下的照旧跳过", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const agent = join(root, ".claude/agents/screenshot-checker.md");
    writeFileSync(agent, "旧版");
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const asked: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await onboard(["--no-agent", "--verbose"], root, async (file) => {
      asked.push(file);
      return "keep";
    });
    const out = log.mock.calls.flat().join("\n");
    log.mockRestore();
    warn.mockRestore();
    expect(asked).toEqual([".claude/agents/screenshot-checker.md"]);
    expect(readFileSync(agent, "utf8")).toBe("旧版");
    expect(existsSync(`${agent}.new`)).toBe(false);
    expect(readFileSync(join(root, ".sandcastle/PROJECT.md"), "utf8")).toBe("人改过");
    expect(out).toMatch(/· \.claude\/agents\/screenshot-checker\.md：已存在，保留|· \.claude\/agents\/screenshot-checker\.md: kept existing/);
  });

  it("onboard 装上 prep-ticket skill；update 只覆盖改过的，再跑没有改动；不碰 .sandcastle/", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const skill = join(root, ".claude/skills/prep-ticket/SKILL.md");
    const original = readFileSync(skill, "utf8");
    expect(original).toContain("prep-ticket");
    // 拆议题规则跟着装上，标签名已填好
    const sizing = readFileSync(join(root, ".claude/skills/prep-ticket/ticket-sizing.md"), "utf8");
    expect(sizing).toContain("ready-for-agent");
    expect(sizing).not.toMatch(/\{\{/);
    writeFileSync(skill, "旧版");
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    expect(await updateClaudeFiles(root, overwrite)).toEqual([".claude/skills/prep-ticket/SKILL.md"]);
    expect(readFileSync(skill, "utf8")).toBe(original);
    expect(await updateClaudeFiles(root, overwrite)).toEqual([]);
    expect(readFileSync(join(root, ".sandcastle/PROJECT.md"), "utf8")).toBe("人改过");
  });

  it("onboard 装上 fill-project-docs skill 和 NOTICE；update 只覆盖改过的，再跑没有改动", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const skill = join(root, ".claude/skills/fill-project-docs/SKILL.md");
    const original = readFileSync(skill, "utf8");
    expect(original).toContain("name: fill-project-docs");
    const notice = readFileSync(join(root, ".claude/skills/fill-project-docs/NOTICE"), "utf8");
    expect(notice).toContain("Matt Pocock");
    expect(notice).toContain("MIT");
    writeFileSync(skill, "旧版");
    expect(await updateClaudeFiles(root, overwrite)).toEqual([".claude/skills/fill-project-docs/SKILL.md"]);
    expect(readFileSync(skill, "utf8")).toBe(original);
    expect(await updateClaudeFiles(root, overwrite)).toEqual([]);
  });

  it("fill-project-docs：description 写明何时用，正文涵盖清单、答案写到哪和自检", () => {
    const skill = readFileSync(new URL("../claude/skills/fill-project-docs/SKILL.md", import.meta.url), "utf8");
    const description = skill.match(/^description: (.+)$/m)?.[1] ?? "";
    expect(description).toMatch(/onboard/);
    expect(description).toMatch(/doctor/);
    for (const s of ["OPEN-QUESTIONS", "GLOSSARY.md", "CONTEXT.md", "ADR", "必须停下", "Stop and ask", "领域与文档", "Domain and docs", "sandpipe doctor"]) {
      expect(skill).toContain(s);
    }
    // 不能有标签占位符：toolFile 会替换它
    expect(skill).not.toMatch(/\{\{L_/);
  });
});

describe("全局 prep-ticket skill", () => {
  it("sandpipe skill 装到 ~/.claude/skills/：标签已填、带拆议题规则；再装没有改动；改过的会被刷回", () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "claude-home-"));
    expect(hasGlobalSkill(claudeDir)).toBe(false);
    expect(installGlobalSkill(claudeDir)).toHaveLength(2);
    expect(hasGlobalSkill(claudeDir)).toBe(true);
    const skill = readFileSync(join(claudeDir, "skills/prep-ticket/SKILL.md"), "utf8");
    expect(skill).toContain("ready-for-agent");
    expect(skill).not.toMatch(/\{\{/);
    expect(existsSync(join(claudeDir, "skills/prep-ticket/ticket-sizing.md"))).toBe(true);
    expect(installGlobalSkill(claudeDir)).toEqual([]);
    writeFileSync(join(claudeDir, "skills/prep-ticket/SKILL.md"), "旧版");
    expect(staleGlobalSkillFiles(claudeDir)).toEqual([join(claudeDir, "skills/prep-ticket/SKILL.md")]);
    expect(installGlobalSkill(claudeDir)).toEqual([join(claudeDir, "skills/prep-ticket/SKILL.md")]);
    expect(readFileSync(join(claudeDir, "skills/prep-ticket/SKILL.md"), "utf8")).toBe(skill);
    rmSync(claudeDir, { recursive: true });
  });

  it("没接 sandcastle 的仓库也能用：没有 PROJECT.md 时退到 CLAUDE.md / AGENTS.md / README，标签名会看项目配置", () => {
    const skill = readFileSync(new URL("../claude/skills/prep-ticket/SKILL.md", import.meta.url), "utf8");
    expect(skill).toMatch(/If `\.sandcastle\/PROJECT\.md` exists/);
    expect(skill).toMatch(/CLAUDE\.md`, `AGENTS\.md`, `README\.md`/);
    expect(skill).toContain("labels.readyForAgent");
    // 标签名只在一处出现（占位符），其余都说「ready label」，项目改了标签名也不会漏
    expect(skill.match(/ready-for-agent|\{\{L_READY_FOR_AGENT\}\}/g)).toHaveLength(1);
  });

  it("Blocked by 的写法：一个 blocker 一行列表项，列表项外的议题号不算（#100）", () => {
    const skill = readFileSync(new URL("../claude/skills/prep-ticket/SKILL.md", import.meta.url), "utf8");
    expect(skill).toContain("one list item per blocker (`- #n`)");
    expect(skill).toContain("issue numbers outside list items (prose, continuation lines) don't count");
  });
});

describe("编辑器类型", () => {
  it("onboard 写 .sandcastle/tsconfig.json（paths 指向本工具的声明文件）并忽略它；老项目由 update 补上", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const tsconfigPath = join(root, ".sandcastle/tsconfig.json");
    const tsconfig = JSON.parse(readFileSync(tsconfigPath, "utf8"));
    expect(tsconfig.compilerOptions.paths).toEqual({ sandpipe: [TYPES_ENTRY] });
    expect(tsconfig.compilerOptions.types).toBeUndefined();
    const ignorePath = join(root, ".sandcastle/.gitignore");
    expect(readFileSync(ignorePath, "utf8").split("\n")).toContain("tsconfig.json");
    // 验收产物（S08c，#260）也在忽略清单里 / Artifact output (S08c, #260) is on the ignore list too
    expect(readFileSync(ignorePath, "utf8").split("\n")).toContain("artifacts/");
    // 范围热更新名单 only.txt 不提交（#874） / The hot-reload scope list only.txt isn't committed (#874)
    expect(readFileSync(ignorePath, "utf8").split("\n")).toContain("only.txt");
    // 教训沉淀的 lessons.md 与 lessons-candidates.json 不提交（#1328，ADR 0004 宿主机本地） / Lesson learning's lessons.md and lessons-candidates.json aren't committed (#1328, ADR 0004 host-local)
    expect(readFileSync(ignorePath, "utf8").split("\n")).toContain("lessons.md");
    expect(readFileSync(ignorePath, "utf8").split("\n")).toContain("lessons-candidates.json");

    // 老项目：没有 tsconfig.json，.gitignore 是旧模板
    rmSync(tsconfigPath);
    writeFileSync(ignorePath, ".env\nlogs/\nworktrees/\n");
    expect(await updateClaudeFiles(root, overwrite)).toEqual([".sandcastle/.gitignore", ".sandcastle/tsconfig.json"]);
    expect(readFileSync(ignorePath, "utf8")).toMatch(/^\.env\nlogs\/\nworktrees\/\n\n# Sandcastle：.*\n# Sandcastle: .*\ntsconfig\.json\nartifacts\/\nonly\.txt\nlessons\.md\nlessons-candidates\.json\n$/);
    expect(await updateClaudeFiles(root, overwrite)).toEqual([]);
  });
});

describe("mergeSettings", () => {
  it("保留已有的 hook 与设置，只加一次（PreToolUse / PostToolUse / Stop 三个事件都登记）", () => {
    const existing = { model: "x", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node a.mjs" }] }] } };
    const once = mergeSettings(existing);
    expect(once.changed).toBe(true);
    expect(once.settings.model).toBe("x");
    expect(once.settings.hooks!.PreToolUse.map((e) => e.matcher)).toEqual(["Bash", "Read"]);
    expect(once.settings.hooks!.PostToolUse[0].matcher).toBe("*");
    // Stop 不看 matcher：matcher 空串，同一条 hook 命令（#846）
    expect(once.settings.hooks!.Stop).toEqual([
      { matcher: "", hooks: [{ type: "command", command: `node "$CLAUDE_PROJECT_DIR"/.claude/hooks/sandcastle-context.mjs` }] },
    ]);
    expect(mergeSettings(once.settings).changed).toBe(false);
    expect(existing.hooks.PreToolUse).toHaveLength(1);
  });

  it("老项目只有 PreToolUse / PostToolUse 段时补上 Stop，已有的其他 hook 不动", () => {
    const existing = { hooks: { PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "other.mjs" }] }] } };
    const out = mergeSettings(existing);
    expect(out.changed).toBe(true);
    expect(out.settings.hooks!.Stop).toHaveLength(1);
    expect(out.settings.hooks!.PostToolUse).toHaveLength(2);
    expect(out.settings.hooks!.PostToolUse[0].hooks[0].command).toBe("other.mjs");
  });
});

describe("mergeGitignore", () => {
  it("补上缺的工作目录和文件（含续接交接文件），已有的（带不带 / 前缀、尾斜杠）不重复；都有时不改", () => {
    const out = mergeGitignore("node_modules\n/.browser-check\n")!;
    expect(out).toMatch(/^node_modules\n\/\.browser-check\n\n# Sandcastle：.*\n# Sandcastle: .*\n\.playwright-cli\/\n\.pr-notes\/\n\.sandcastle-handoff\.md\n$/);
    expect(mergeGitignore(out)).toBeUndefined();
    expect(mergeGitignore("")).toContain(".browser-check/");
    // 只缺交接文件这一行时也补上
    // Adds the line when only the handoff file entry is missing
    expect(mergeGitignore(".browser-check/\n.playwright-cli/\n.pr-notes/\n")).toContain(".sandcastle-handoff.md");
  });
});

describe("containerfileSource", () => {
  it("所有项目都装 playwright-cli + Chromium（没有网页界面也装）；python 加工具链", () => {
    const base = detectProject(nodeRepo());
    const node = containerfileSource(containerTemplate, base);
    expect(node).toContain("playwright");
    // pnpm 装进镜像，而且在切到 agent 用户之前（全局装要 root）
    expect(node.indexOf("RUN npm install -g pnpm@10.4.1")).toBeGreaterThan(-1);
    expect(node.indexOf("RUN npm install -g pnpm@10.4.1")).toBeLessThan(node.indexOf("USER "));
    const py = containerfileSource(containerTemplate, { ...base, webUi: false, language: "python", packageManagerSpec: undefined });
    expect(py).toContain("playwright");
    expect(py).toContain("python3-venv");
    expect(py).toContain("ENTRYPOINT");
    expect(py).not.toContain("pnpm");
  });

  it("远端是 GitLab：装 glab（官方 release 的 .deb、按 CPU 架构下载），不再装 gh、没有 TODO；浏览器验收段保留", () => {
    const base = detectProject(nodeRepo());
    const gl = containerfileSource(containerTemplate, { ...base, forge: { kind: "gitlab", host: "gitlab.com", path: "acme/shop" } });
    expect(gl).toContain("# 装 GitLab CLI");
    expect(gl).toMatch(/glab_[\d.]+_linux_\$\(dpkg --print-architecture\)\.deb/);
    expect(gl).not.toContain("gh.deb");
    expect(gl).not.toContain("TODO");
    expect(gl).toContain("playwright");
    // GitHub 远端不变：照旧装 gh，不出现 glab 的下载
    // A GitHub remote is unchanged: gh is still installed, no glab download appears
    const gh = containerfileSource(containerTemplate, base);
    expect(gh).toContain("apt-get install -y /tmp/gh.deb");
    expect(gh).not.toContain("glab_");
  });

  it("工具链固定到精确版本：FROM、gh、Claude CLI、uv 都带版本号（镜像哈希即工具链指纹）", () => {
    const base = detectProject(nodeRepo());
    const node = containerfileSource(containerTemplate, base);
    expect(node).toMatch(/FROM node:22\.\d+\.\d+-bookworm/);
    expect(node).toMatch(/gh_\d+\.\d+\.\d+_linux_/);
    expect(node).toMatch(/install\.sh \| bash -s \d/);
    const py = containerfileSource(containerTemplate, { ...base, language: "python", packageManagerSpec: undefined });
    expect(py).toMatch(/uv==\d+\.\d+\.\d+/);
  });
});

describe("非网页项目也默认装好浏览器验收的产物", () => {
  it("Containerfile 含 playwright，.gitignore 有工作目录和文件，screenshot-checker 子代理装上", () => {
    const root = pythonRepo();
    const f = detectProject(root);
    expect(f.webUi).toBe(false);
    installFiles(root, f);
    expect(readFileSync(join(root, ".sandcastle/Containerfile"), "utf8")).toContain("playwright");
    const ignore = readFileSync(join(root, ".gitignore"), "utf8");
    for (const d of [".browser-check/", ".playwright-cli/", ".pr-notes/", ".sandcastle-handoff.md"]) expect(ignore).toContain(d);
    expect(existsSync(join(root, ".claude/agents/screenshot-checker.md"))).toBe(true);
  });
});

describe("test-runner 子代理", () => {
  it("onboard 装上 .claude/agents/test-runner.md，内容和源模板一致；模板能跑 Bash、只回结论", () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    const p = join(root, ".claude/agents/test-runner.md");
    const src = readFileSync(new URL("../claude/agents/test-runner.md", import.meta.url), "utf8");
    expect(existsSync(p)).toBe(true);
    expect(readFileSync(p, "utf8")).toBe(src);
    // 模板能力钉住：能跑 Bash（长输出命令交给它跑的前提）、正文要求输出写文件、只回失败用例名 + 首条错误 / Pin the template's abilities: Bash (the premise of handing long-output commands to it), body demands output-to-file and conclusions only
    expect(src).toMatch(/^name: test-runner$/m);
    expect(src).toMatch(/^tools:.*\bBash\b/m);
    expect(src).toContain("写进文件");
    expect(src).toContain("首条错误");
    expect(src).not.toContain("screenshot-checker");
  });
});

describe("browserHints", () => {
  it("找出提到浏览器验收的文档、旧 .sandcastle 提示词和 scripts/ 里建数据的脚本", () => {
    const root = nodeRepo();
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "test/README.md"), "## 浏览器验收（ego-browser）\n先跑 scripts/browser-lab.ts\n");
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts/browser-lab.ts"), "");
    writeFileSync(join(root, "scripts/build.ts"), "");
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/implement-prompt.md"), "起 dev server，用 playwright 登录");
    const hints = detectProject(root).browserHints;
    expect(hints).toEqual(expect.arrayContaining(["test/README.md", "scripts/browser-lab.ts", ".sandcastle/implement-prompt.md"]));
    expect(hints).not.toContain("scripts/build.ts");
  });
});

describe("onboardPrompt", () => {
  it("给 agent 的示例 PROJECT.md 能通过校验", () => {
    const example = readFileSync(new URL("../templates/example-PROJECT.md", import.meta.url), "utf8");
    expect(parseProjectDoc(example).hasBrowser).toBe(true);
  });

  it("浏览器验收是必经的一步：先读已有资料，拼不全就把具体问题写进缺口清单", () => {
    const p = onboardPrompt(detectProject(nodeRepo()));
    expect(p).toContain("先读项目已有资料");
    expect(p).toContain("browserHints");
    expect(p).toContain("ego-browser");
    expect(p).toContain("换成沙箱里的 `playwright-cli`");
    expect(p).toContain("dev server 启动命令与端口");
    expect(p).toContain("PROJECT.md「浏览器验收」");
    expect(onboardPrompt(detectProject(pythonRepo()), "en")).toContain("PROJECT.md「Browser check」");
  });

  it("「安全与部署」是可选节：模板有标题和阶段表行，写法要求说明拿不准的写进缺口清单", () => {
    const p = onboardPrompt(detectProject(nodeRepo()));
    expect(p).toContain("## 安全与部署");
    expect(p).toContain("安全与部署    prep、implement（可选）");
    expect(p).toContain("处理不可信输入的约定");
    expect(p).toContain("哪些改动要用生产模式实测");
    expect(p).toContain("拿不准的写进缺口清单");
  });

  it("事实、模板、示例都填进去，没有残留占位符", () => {
    const p = onboardPrompt(detectProject(nodeRepo()));
    expect(p).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(p).toContain('"packageManager": "pnpm"');
    expect(p).toContain("shop-admin");
  });

  it("默认允许写缺口清单，并写明格式；清单不在可写列表里时要求不要动它", () => {
    const f = detectProject(nodeRepo());
    const p = onboardPrompt(f);
    expect(p).toContain("OPEN-QUESTIONS.md");
    expect(p).toContain("→");
    expect(p).toContain("[意图]");
    expect(p).not.toContain("需要人确认");
    expect(p).not.toContain("待补");
    const only = onboardPrompt(f, "zh", [".sandcastle/PROJECT.md"]);
    expect(only).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(only).toContain("不要动它");
    expect(only).not.toContain("[意图]");
  });

  it("英文变体：清单类别用 [convention] / [intent]，没有残留占位符", () => {
    const p = onboardPrompt(detectProject(pythonRepo()), "en");
    expect(p).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(p).toContain("[intent]");
    expect(p).toContain("[convention]");
    expect(p).toContain("# Open questions");
  });

  it("agentWritable：清单已存在时只给 PROJECT.md", () => {
    const root = nodeRepo();
    expect(agentWritable(root)).toEqual([".sandcastle/PROJECT.md", ".sandcastle/OPEN-QUESTIONS.md"]);
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "# 缺口清单\n");
    expect(agentWritable(root)).toEqual([".sandcastle/PROJECT.md"]);
  });
});

describe("questionsPrompt / --questions-only", () => {
  const projectMd = "## 概况\n\n独有的标记 shop-marker-42\n";
  const files = (root: string): string[] => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.name === ".git" || e.name === "node_modules") continue;
        if (e.isDirectory()) walk(rel);
        else out.push(`${rel}:${readFileSync(join(root, rel), "utf8")}`);
      }
    };
    walk("");
    return out.sort();
  };

  it("中文：有现有 PROJECT.md 和清单路径，只许写清单，没有残留占位符", () => {
    const p = questionsPrompt(detectProject(nodeRepo()), "zh", projectMd);
    expect(p).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(p).toContain("shop-marker-42");
    expect(p).toContain('"packageManager": "pnpm"');
    expect(p).toContain("`.sandcastle/OPEN-QUESTIONS.md`");
    expect(p).not.toContain("`.sandcastle/PROJECT.md`、");
    expect(p).not.toContain("用 Write 写 `.sandcastle/PROJECT.md`");
    expect(p).toContain("[意图]");
    expect(p).not.toContain("需要人确认");
  });

  it("缺口清单提示词：有网页界面却没有浏览器验收时必须列出具体问题", () => {
    const p = questionsPrompt(detectProject(nodeRepo()), "zh", projectMd);
    expect(p).toContain("browserHints");
    for (const q of ["dev server 的启动命令与端口", "验收数据怎么建", "登录方式与账号", "dev server 需要的环境变量"]) expect(p).toContain(q);
    expect(p).toContain("PROJECT.md「浏览器验收」");
  });

  it("英文：清单类别用 [convention] / [intent]，没有残留占位符", () => {
    const p = questionsPrompt(detectProject(pythonRepo()), "en", projectMd);
    expect(p).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(p).toContain("shop-marker-42");
    expect(p).toContain("[intent]");
    expect(p).toContain("# Open questions");
  });

  it("「写到哪」只许用现有节名：中文列中文节名，英文列英文节名，写明不能新建节", () => {
    const zh = Object.values(SECTIONS).map((s) => `「${s}」`);
    const en = Object.values(SECTIONS_EN).map((s) => `「${s}」`);
    for (const p of [questionsPrompt(detectProject(nodeRepo()), "zh", projectMd), onboardPrompt(detectProject(nodeRepo()), "zh")]) {
      for (const s of zh) expect(p).toContain(s);
      expect(p).not.toContain(en.join("、"));
      expect(p).toContain("不能新建");
    }
    const qEn = questionsPrompt(detectProject(pythonRepo()), "en", projectMd);
    const oEn = onboardPrompt(detectProject(pythonRepo()), "en");
    for (const p of [qEn, oEn]) {
      for (const s of en) expect(p).toContain(s);
      expect(p).not.toContain(zh.join("、"));
      expect(p).toContain("不能新建");
    }
    // 完整 onboard 带着中文模板（开头的规则把节名映射成英文），只有 --questions-only 能断言一个中文节名都没有。
    // A full onboard carries the Chinese template (the rule up front maps titles to English); only --questions-only can assert no Chinese title at all.
    for (const s of zh) expect(qEn).not.toContain(s);
  });

  it("questionsOnlyPrecheck：清单已存在 / 没有 PROJECT.md / 都满足", () => {
    const root = nodeRepo();
    expect(questionsOnlyPrecheck(root)).toContain("onboard");
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), projectMd);
    expect(questionsOnlyPrecheck(root)).toBeNull();
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "# 缺口清单\n");
    expect(questionsOnlyPrecheck(root)).toContain("OPEN-QUESTIONS.md");
  });

  it("onboard --questions-only：清单已存在时不生成也不改动任何文件", async () => {
    const root = nodeRepo();
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), projectMd);
    writeFileSync(join(root, ".sandcastle/OPEN-QUESTIONS.md"), "# 缺口清单\n");
    const before = files(root);
    await onboard(["--questions-only"], root);
    expect(files(root)).toEqual(before);
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });

  it("onboard --questions-only：没有 PROJECT.md 时也不生成任何文件", async () => {
    const root = nodeRepo();
    const before = files(root);
    await onboard(["--questions-only"], root);
    expect(files(root)).toEqual(before);
  });

  it("--questions-only 和 --no-agent 不能同时给", async () => {
    await expect(onboard(["--questions-only", "--no-agent"], nodeRepo())).rejects.toThrow("--questions-only");
  });

  // --model / --lang 缺值（#1259）：下一项缺失或以 - 开头时 onboard 自己报错，不再拿到 undefined 当默认值；
  // 报错发生在任何文件动作之前。
  // Missing --model / --lang values (#1259): onboard itself errors when the next item is absent or starts with -,
  // instead of yielding undefined as a default; the error lands before any file action.
  it("--model / --lang 缺值时报错，不执行 onboard（#1259 验收标准 3）", async () => {
    const root = nodeRepo();
    await expect(onboard(["--model"], root)).rejects.toThrow("--model 需要一个值");
    await expect(onboard(["--model", "--lang", "en"], root)).rejects.toThrow("--model 需要一个值");
    await expect(onboard(["--lang"], root)).rejects.toThrow("--lang 需要一个值");
    await expect(onboard(["--lang", "--no-agent"], root)).rejects.toThrow("--lang 需要一个值");
    await expect(onboard(["--model="], root)).rejects.toThrow("--model 需要一个值");
    expect(existsSync(join(root, ".sandcastle"))).toBe(false);
  });

  it("--model=<值> / --lang=<值> 的等号写法也认（#1259）", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // vitest 固定 SANDPIPE_LANG=zh：空串算没设，--lang=en 才生效
    // vitest pins SANDPIPE_LANG=zh: an empty string counts as unset so --lang=en takes effect
    vi.stubEnv("SANDPIPE_LANG", "");
    try {
      await onboard(["--no-agent", "--model=opus", "--lang=en"], root, async () => "keep");
      const out = [...log.mock.calls.flat(), ...warn.mock.calls.flat()].join("\n");
      expect(out).not.toMatch(/[一-鿿]/);
      expect(out).toMatch(/^Language  English \(from --lang/m);
    } finally {
      vi.unstubAllEnvs();
      // onboard 改了全局终端语言，复原成中文 / onboard changed the global terminal language; restore Chinese
      setTermLanguage("zh", {});
      log.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("生成文件的语言 / language of generated files", () => {
  const han = /\p{Script=Han}/u;
  it("Containerfile 的注释中英成对：每行中文注释后面跟一行英文", () => {
    const f = { ...detectProject(nodeRepo()), language: "python" as const };
    const comments = containerfileSource(containerTemplate, f).split("\n").map((l) => l.trim()).filter((l) => /^(\/\/|#) /.test(l) && !l.startsWith("//   "));
    for (const [i, l] of comments.entries()) if (han.test(l)) expect(comments.slice(i + 1).find((x) => !han.test(x)), l).toBeDefined();
    expect(comments.filter((l) => han.test(l)).length).toBeGreaterThan(0);
    expect(comments.filter((l) => !han.test(l)).length).toBeGreaterThan(0);
  });

  it("配置注释只用项目语言（#388）：zh 项目的注释全中文，en 项目全英文，两边行数相同", () => {
    const f = { ...detectProject(nodeRepo()), language: "python" as const };
    const commentsOf = (lang: "zh" | "en") =>
      configSource(f, "sandpipe", lang).split("\n").map((l) => l.trim()).filter((l) => /^(\/\/|#) /.test(l) && !l.startsWith("//   "));
    const zh = commentsOf("zh");
    expect(zh.length).toBeGreaterThan(0);
    expect(zh.every((l) => han.test(l)), zh.join("\n")).toBe(true);
    const en = commentsOf("en");
    expect(en.length).toBe(zh.length);
    expect(en.every((l) => !han.test(l)), en.join("\n")).toBe(true);
  });

  it("英文项目：PROJECT.md 草稿用英文标题和 TODO，能通过校验；配置写 language: en；提示词开头是输出语言", () => {
    const f = detectProject(pythonRepo());
    const draft = projectDocDraft(f, "en");
    expect(draft).toContain("## Overview");
    expect(draft).toContain("<!-- TODO:");
    expect(draft).not.toMatch(han);
    expect(parseProjectDoc(draft).commit).toMatch(/English/);
    expect(configSource(f, "sandpipe", "en")).toContain('language: "en",');
    expect(onboardPrompt(f, "en")).toMatch(/^Output language: .*概况 → `## Overview`/);
    expect(onboardPrompt(f, "zh")).not.toMatch(/^Output language/);
    expect(parseProjectDoc(projectDocDraft(f, "zh")).overview).toBeDefined();
  });
});

describe("在项目外运行 onboard / update", () => {
  it("onboard 在非 git 目录或仓库子目录里报错，不写任何文件", async () => {
    const plain = mkdtempSync(join(tmpdir(), "sandpipe-plain-"));
    await expect(onboard(["--no-agent"], plain)).rejects.toThrow(/不是 git 仓库|isn't a git repository/);
    expect(readdirSync(plain)).toEqual([]);
    const root = nodeRepo();
    const sub = join(root, "pkg");
    mkdirSync(sub);
    expect(() => assertRepoRoot(sub)).toThrow(/不在仓库根目录|Not in the repository root/);
    expect(() => assertRepoRoot(root)).not.toThrow();
  });

  it("update 在没接入的目录里报错，不写任何文件", async () => {
    const plain = mkdtempSync(join(tmpdir(), "sandpipe-plain-"));
    await expect(updateClaudeFiles(plain, overwrite)).rejects.toThrow("sandcastle.config.ts");
    expect(readdirSync(plain)).toEqual([]);
  });
});

describe("prefixLines", () => {
  it("凑齐的完整行加前缀返回，半行留到下一个 chunk 或 flush", () => {
    const p = prefixLines("  [claude] ");
    expect(p.push("第一行\nWarning: expired\n")).toBe("  [claude] 第一行\n  [claude] Warning: expired\n");
    expect(p.push("半")).toBe("");
    expect(p.push("行\n")).toBe("  [claude] 半行\n");
    expect(p.flush()).toBe("");
  });

  it("结束时把剩下的半行补一个换行输出，之后再 flush 为空", () => {
    const p = prefixLines("[x] ");
    expect(p.push("a\nb")).toBe("[x] a\n");
    expect(p.flush()).toBe("[x] b\n");
    expect(p.flush()).toBe("");
  });

  it("空 chunk 不产出任何内容", () => {
    const p = prefixLines("> ");
    expect(p.push("")).toBe("");
    expect(p.flush()).toBe("");
  });
});

describe("claude 输出按 UTF-8 流式解码", () => {
  const zhong = Buffer.from("中");

  it("prefixLines 收 Buffer：「中」的 3 个字节拆成两个 chunk 也拼出完整的字", () => {
    const p = prefixLines("[c] ");
    expect(p.push(zhong.subarray(0, 1))).toBe("");
    expect(p.push(Buffer.concat([zhong.subarray(1), Buffer.from("\n")]))).toBe("[c] 中\n");
    expect(p.push(zhong.subarray(0, 2))).toBe("");
    expect(p.push(zhong.subarray(2))).toBe("");
    expect(p.flush()).toBe("[c] 中\n");
  });

  it("outputCollector：拆开的多字节字符拼回完整，上限按字节数算", () => {
    const c = outputCollector(5);
    expect(c.push(zhong.subarray(0, 2))).toBe(true);
    expect(c.push(zhong.subarray(2))).toBe(true);
    expect(c.text()).toBe("中");
    expect(c.push(Buffer.from("ab"))).toBe(true);
    expect(c.push(Buffer.from("c"))).toBe(false);
  });
});

describe("agentFailureMessage", () => {
  it("退出码 / 原因在前，stderr 末尾几行按 [claude] 前缀跟在后面", () => {
    expect(agentFailureMessage("claude 退出码 1", ["a", "b"])).toBe("claude 退出码 1\n  [claude] a\n  [claude] b");
  });

  it("只保留最后 5 行；没有 stderr 时只有原因本身", () => {
    expect(agentFailureMessage("r", ["1", "2", "3", "4", "5", "6", "7"])).toBe(
      "r\n  [claude] 3\n  [claude] 4\n  [claude] 5\n  [claude] 6\n  [claude] 7",
    );
    expect(agentFailureMessage("r", [])).toBe("r");
  });
});

describe("起 agent 的提示和 .env 那一步", () => {
  it("提示写明在本机用 claude -p 跑、用本机 Claude Code 登录的账号，不是 .env 的 token", () => {
    for (const kind of ["doc", "questions"] as const) {
      const zh = agentStartHint(kind, "opus");
      expect(zh).toContain("claude -p");
      expect(zh).toContain("本机 Claude Code 登录");
      expect(zh).toContain("不是 .sandcastle/.env 里的 token");
      expect(zh).toContain("opus");
    }
    expect(agentStartHint("doc", "opus")).toContain(".sandcastle/PROJECT.md");
    expect(agentStartHint("questions", "opus")).toContain(OPEN_QUESTIONS);
  });

  it("英文文案", () => {
    try {
      setTermLanguage("en", {});
      for (const kind of ["doc", "questions"] as const) {
        const en = agentStartHint(kind, "opus");
        expect(en).toContain("claude -p");
        expect(en).toContain("local Claude Code login");
        expect(en).toContain("not the token in .sandcastle/.env");
      }
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("下一步的 .env 提示写明流水线用的 token 和与本机登录无关", () => {
    const zh = envStepHint("GH_TOKEN");
    expect(zh).toContain("cp .sandcastle/.env.example .sandcastle/.env");
    expect(zh).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(zh).toContain("claude setup-token");
    expect(zh).toContain("ANTHROPIC_API_KEY");
    expect(zh).toContain("GH_TOKEN 填 agent 账号的 token");
    expect(zh).toContain("与本机 Claude Code 登录无关");
  });

  it(".env 提示的英文文案", () => {
    try {
      setTermLanguage("en", {});
      const en = envStepHint("GH_TOKEN");
      expect(en).toContain("cp .sandcastle/.env.example .sandcastle/.env");
      expect(en).toContain("CLAUDE_CODE_OAUTH_TOKEN");
      expect(en).toContain("claude setup-token");
      expect(en).toContain("ANTHROPIC_API_KEY");
      expect(en).toContain("GH_TOKEN");
      expect(en).toMatch(/independent of .*local Claude Code login/);
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("GitLab 远端：.env 提示写的是 GITLAB_TOKEN", () => {
    const zh = envStepHint("GITLAB_TOKEN");
    expect(zh).toContain("GITLAB_TOKEN 填 agent 账号的 token");
    expect(zh).not.toContain("GH_TOKEN");
  });

  it("提交推送那一步写明命令和沙箱从 origin/main 建分支", () => {
    const zh = pushStepHint();
    expect(zh).toContain("git push");
    expect(zh).toContain("origin/main");
    expect(zh).toContain("接入 sandpipe");
    try {
      setTermLanguage("en", {});
      const en = pushStepHint();
      expect(en).toContain("git push");
      expect(en).toContain("origin/main");
      expect(en).toContain("Onboard sandpipe");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("有宿主机服务：「下一步」里有改成 isolation.services + internal 的一步，生成的配置仍写 default（#413 决定 B）", async () => {
    const root = nodeRepo();
    writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/app\nREDIS_URL=redis://localhost:6379/0\n");
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain("isolation.services");
      expect(out).toContain('postgres: { mode: "perTicket", envKey: "DATABASE_URL" }');
      expect(out).toContain('redis: { envKey: "REDIS_URL" }');
      expect(out).toContain('network 那行改成 { mode: "internal" }');
      // 只提示，不改生成的配置（#413 决定 B：第一个议题照样跑通）/ Hint only, the generated config stays (#413 decision B: the first ticket still runs)
      const config = readFileSync(join(root, ".sandcastle/sandcastle.config.ts"), "utf8");
      expect(config).toContain('network: { mode: "default" }');
      expect(config).not.toContain("services:");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("没有宿主机服务：「下一步」里没有这段", async () => {
    const root = pythonRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).not.toContain("isolation.services");
      expect(out).not.toContain("internal");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("「下一步」每步一行：最后一步只给上线清单的链接，不再展开 baseline → 金丝雀 → 小议题 → 自动合并", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain("上线清单：https://github.com/kobe4cn/sandcastle-releases/blob/HEAD/docs/onboarding-checklist.zh-CN.md");
      expect(out).not.toContain("金丝雀");
      expect(out).not.toContain("自动合并");
      // 每步一行带编号，清单链接那步也在编号里
      // One numbered line per step, the checklist-link step included
      expect(out).toMatch(/^  \d+\. 上线清单：https:\/\/github\.com\//m);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("「下一步」不再让人手动建镜像：doctor --fix 那步写明会建镜像、第一次要几分钟", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain("sandpipe doctor --fix 检查一遍");
      expect(out).toContain("顺带建好标签和镜像");
      expect(out).toContain("第一次建镜像要几分钟");
      expect(out).not.toContain("podman build");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("「下一步」补上 GH_TOKEN 和提交推送两步：推送在 doctor --fix 之前（#460）", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      // GitHub 远端：.env 那步点名 GH_TOKEN
      // GitHub remote: the .env step names GH_TOKEN
      expect(out).toContain("GH_TOKEN 填 agent 账号的 token");
      // 提交推送那步在 doctor --fix 之前，与 README 的步骤一致
      // The commit-and-push step comes before doctor --fix, matching the README's order
      expect(out).toContain("git push");
      expect(out).toContain("origin/main");
      expect(out.indexOf("git push")).toBeLessThan(out.indexOf("doctor --fix"));
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("「下一步」doctor --fix 建镜像的英文文案", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "human edit");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // vitest 固定 SANDPIPE_LANG=zh：空串算没设，--lang en 才生效
    // vitest pins SANDPIPE_LANG=zh: an empty string counts as unset so --lang en takes effect
    vi.stubEnv("SANDPIPE_LANG", "");
    try {
      await onboard(["--no-agent", "--lang", "en"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain("sandpipe doctor --fix to check everything");
      expect(out).toContain("and create the labels and the image");
      expect(out).toContain("the first image build takes a few minutes");
      expect(out).not.toContain("podman build");
    } finally {
      vi.unstubAllEnvs();
      // onboard 改了全局终端语言，复原成中文
      // onboard changed the global terminal language; restore Chinese
      setTermLanguage("zh", {});
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("onboard 的「下一步」里有带 token 说明的 .env 一步", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain("CLAUDE_CODE_OAUTH_TOKEN");
      expect(out).toContain("claude setup-token");
      expect(out).toContain("与本机 Claude Code 登录无关");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("--lang en（且没设 SANDPIPE_LANG）时整段终端输出都是英文，有语言行和清单链接", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "human edit");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // vitest 固定 SANDPIPE_LANG=zh：空串算没设，终端才能跟着 --lang 走
    // vitest pins SANDPIPE_LANG=zh: an empty string counts as unset, letting the terminal follow --lang
    vi.stubEnv("SANDPIPE_LANG", "");
    try {
      await onboard(["--no-agent", "--lang", "en"], root, async () => "keep");
      const out = [...log.mock.calls.flat(), ...warn.mock.calls.flat()].join("\n");
      expect(out).not.toMatch(/[一-鿿]/);
      expect(out).toMatch(/^Language  English \(from --lang/m);
      expect(out).toContain("Launch checklist: https://github.com/kobe4cn/sandcastle-releases/blob/HEAD/docs/onboarding-checklist.md");
    } finally {
      vi.unstubAllEnvs();
      // onboard 改了全局终端语言，复原成中文
      // onboard changed the global terminal language; restore Chinese
      setTermLanguage("zh", {});
      log.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("languageSource / languageLine", () => {
  // 只改语言相关字段：basis / commitLanguage 的组合自己造，不依赖夹具探测出哪种
  // Override just the language fields: make the basis / commitLanguage combinations instead of relying on what the fixture detects
  const langFacts = (basis: "commits" | "few-commits" | "docs" | "lang", commitLanguage: "zh" | "en") => ({
    ...detectProject(nodeRepo()),
    commitLanguage,
    commitLanguageBasis: basis,
  });

  it("来源顺序：SANDPIPE_LANG（无效值也算设了）→ --lang → commitLanguageBasis；提交够多时给了 --lang，来源仍是 --lang", () => {
    expect(languageSource(undefined, langFacts("commits", "zh"), {})).toBe("commits");
    expect(languageSource("en", langFacts("commits", "zh"), {})).toBe("flag");
    expect(languageSource(undefined, langFacts("commits", "zh"), { SANDPIPE_LANG: "en" })).toBe("env");
    // 与 setTermLanguage 同口径：fr 这类无效值也算设了
    expect(languageSource(undefined, langFacts("commits", "zh"), { SANDPIPE_LANG: "fr" })).toBe("env");
    expect(languageSource(undefined, langFacts("few-commits", "zh"), {})).toBe("few-commits");
    expect(languageSource(undefined, langFacts("docs", "zh"), {})).toBe("docs");
    // basis 是 lang（applyLangArg 设的）时按 --lang 算
    expect(languageSource(undefined, langFacts("lang", "en"), {})).toBe("flag");
  });

  it("languageLine：写明语言、来源和怎么换（--lang / SANDPIPE_LANG）", () => {
    expect(languageLine(undefined, langFacts("commits", "zh"), {})).toBe(
      "语言  中文（按提交信息判断；要英文用 --lang en，或设 SANDPIPE_LANG=en）",
    );
    expect(languageLine("en", langFacts("lang", "en"), {})).toBe(
      "语言  英文（按 --lang；要中文用 --lang zh，或设 SANDPIPE_LANG=zh）",
    );
    expect(languageLine(undefined, langFacts("docs", "zh"), {})).toContain("提交太少，按文档判断");
    expect(languageLine(undefined, langFacts("few-commits", "zh"), {})).toContain("提交太少，按仅有的提交或默认");
    // 设了 SANDPIPE_LANG：终端跟它走，怎么换也只指它
    expect(languageLine(undefined, langFacts("commits", "zh"), { SANDPIPE_LANG: "zh" })).toBe(
      "语言  中文（按 SANDPIPE_LANG；要英文设 SANDPIPE_LANG=en）",
    );
  });

  it("SANDPIPE_LANG 和文件语言不一致时，终端和生成的文件分别写清楚", () => {
    expect(languageLine("en", langFacts("commits", "zh"), { SANDPIPE_LANG: "zh" })).toBe(
      "语言  终端中文（按 SANDPIPE_LANG），生成的文件 英文（按 --lang）",
    );
    // 只设了 SANDPIPE_LANG、提交语言和它不同：同样分开写
    expect(languageLine(undefined, langFacts("commits", "en"), { SANDPIPE_LANG: "zh" })).toBe(
      "语言  终端中文（按 SANDPIPE_LANG），生成的文件 英文（按提交信息判断）",
    );
  });

  it("英文文案", () => {
    try {
      setTermLanguage("en", {});
      expect(languageLine(undefined, langFacts("commits", "zh"), {})).toBe(
        "Language  Chinese (judged from commit messages; for English use --lang en, or set SANDPIPE_LANG=en)",
      );
      expect(languageLine("en", langFacts("commits", "zh"), { SANDPIPE_LANG: "zh" })).toBe(
        "Language  terminal Chinese (from SANDPIPE_LANG), generated files English (from --lang)",
      );
      expect(languageLine(undefined, langFacts("docs", "zh"), {})).toContain("too few commits: judged from the docs");
      expect(languageLine(undefined, langFacts("few-commits", "zh"), {})).toContain("too few commits: the few there are, or the default");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("onboard 的阶段摘要（--verbose 才打明细）", () => {
  it("detectSummary：有网页界面没配 e2e 时三行——项目 / 平台 / 基线，门槛 / 受保护路径条数 / 网页界面，第三行提示把 e2e 接进门槛；不打印正则字面量", () => {
    const f = detectProject(nodeRepo());
    expect(f.protectedPaths.length).toBeGreaterThan(0);
    const lines = detectSummary(f);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("shop");
    expect(lines[0]).toContain("node/pnpm");
    expect(lines[0]).toContain("github acme/shop");
    expect(lines[0]).toContain("基线 main");
    expect(lines[1]).toContain("门槛 typecheck + lint + test");
    expect(lines[1]).toContain(`受保护路径 ${f.protectedPaths.length} 条`);
    expect(lines[1]).toContain("有网页界面");
    expect(lines[2]).toMatch(/浏览器 e2e[\s\S]*gate\.script[\s\S]*gate\.services[\s\S]*docs\/config\.zh-CN\.md/);
    // 只给条数：第二行里不能出现正则字面量的斜杠
    // Count only: no slash from a regex literal may appear on the second line
    expect(lines[1]).not.toContain("/");
  });

  it("detectSummary：配了 e2e（package.json 有 test:e2e script）时不打第三行，仍是两行", () => {
    const root = nodeRepo();
    const pkg = join(root, "package.json");
    const json = JSON.parse(readFileSync(pkg, "utf8")) as { scripts: Record<string, string> };
    json.scripts["test:e2e"] = "playwright test";
    writeFileSync(pkg, JSON.stringify(json));
    const lines = detectSummary(detectProject(root));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("门槛 typecheck + lint + test");
  });

  it("filesSummary：已存在没动的（skipped / kept / unchanged）都算跳过，updated 单独计数，saved-new 不计数", () => {
    expect(filesSummary([{ file: "a", status: "written" }, { file: "b", status: "written" }, { file: "c", status: "skipped" }])).toBe(
      "文件  新建 2 个，跳过 1 个（已存在）",
    );
    expect(filesSummary([{ file: "a", status: "kept" }, { file: "b", status: "unchanged" }, { file: "c", status: "updated" }, { file: "d", status: "saved-new" }])).toBe(
      "文件  新建 0 个，跳过 2 个（已存在），更新 1 个",
    );
  });

  it("validationSummary：PROJECT.md 是否通过、缺口清单条数；没生成 / 没过不用计数表达", () => {
    expect(validationSummary(true, { count: 5, state: "ok" })).toBe("校验  PROJECT.md ✓ · 缺口清单 5 条");
    expect(validationSummary(true, { count: 0, state: "ok" })).toBe("校验  PROJECT.md ✓ · 缺口清单 0 条");
    expect(validationSummary(false, { count: 3, state: "ok" })).toBe("校验  PROJECT.md ✗ · 缺口清单 3 条");
    expect(validationSummary(true, { count: 0, state: "missing" })).toContain("缺口清单（没生成）");
    expect(validationSummary(true, { count: 0, state: "invalid" })).toContain("缺口清单 ✗");
  });

  it("agentDoneLine：doc 写「完成」和笔记路径，questions 不写 logs 只写「完成」", () => {
    expect(agentDoneLine("doc")).toBe("完成，笔记见 .sandcastle/logs/onboard.md");
    expect(agentDoneLine("questions")).toBe("完成");
  });

  it("英文文案", () => {
    try {
      setTermLanguage("en", {});
      const f = detectProject(nodeRepo());
      const lines = detectSummary(f);
      expect(lines[0]).toContain("Detect  shop");
      expect(lines[0]).toContain("base main");
      expect(lines[1]).toContain("gate typecheck + lint + test");
      expect(lines[1]).toContain(`· ${f.protectedPaths.length} protected path(s) ·`);
      expect(lines[1]).toContain("web UI");
      expect(lines[2]).toMatch(/browser e2e[\s\S]*gate\.script[\s\S]*gate\.services[\s\S]*docs\/config\.md/);
      expect(filesSummary([{ file: "a", status: "written" }, { file: "b", status: "skipped" }])).toBe("Files  1 written, 1 skipped (already present)");
      expect(filesSummary([{ file: "a", status: "kept" }, { file: "b", status: "updated" }])).toBe("Files  0 written, 1 skipped (already present), 1 updated");
      expect(validationSummary(true, { count: 5, state: "ok" })).toBe("Checks  PROJECT.md ✓ · 5 open question(s)");
      expect(validationSummary(true, { count: 0, state: "missing" })).toContain("open questions (not written)");
      expect(validationSummary(false, { count: 0, state: "invalid" })).toContain("open questions ✗");
      expect(agentDoneLine("doc")).toBe("Done; notes in .sandcastle/logs/onboard.md");
      expect(agentDoneLine("questions")).toBe("Done");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("默认输出收成阶段摘要：探测摘要（没配 e2e 时多一行提示）、文件一行计数、校验一行；没有逐个文件行、命令明细和正则字面量", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain("探测  shop");
      expect(out).toMatch(/受保护路径 \d+ 条/);
      expect(out).not.toContain("命令：");
      expect(out).not.toContain("受保护路径：");
      expect(out).toMatch(/文件  新建 \d+ 个，跳过 \d+ 个（已存在）/);
      expect(out).not.toContain("：写入");
      expect(out).not.toContain("：已存在，跳过");
      expect(out).not.toContain("：无需改动");
      expect(out).toContain("校验  PROJECT.md ✓");
      expect(out).toContain("缺口清单（没生成）");
      expect(warn.mock.calls.flat().join("\n")).toContain("⚠ 没有生成缺口清单");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("默认输出有语言一行：写明当前语言、来源和怎么换", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      // vitest 固定 SANDPIPE_LANG=zh：终端来源是它，怎么换也指它
      // vitest pins SANDPIPE_LANG=zh: the terminal's source is it, and so is the switch hint
      expect(out).toMatch(/^语言  中文（按 SANDPIPE_LANG；要英文设 SANDPIPE_LANG=en）$/m);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("--verbose 打完整明细：各命令、受保护路径的正则、逐个文件的状态行、缺口清单明细", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, OPEN_QUESTIONS), "# 缺口清单\n- [规范] 用什么测试风格？ → PROJECT.md「测试」\n");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent", "--verbose"], root, async () => "keep");
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain("命令：typecheck=");
      expect(out).toContain("受保护路径：");
      expect(out).toMatch(/· \.sandcastle\/\S+：已存在，跳过/);
      expect(out).toContain("✓ 缺口清单还有 1 条");
      expect(out).toContain("缺口清单 1 条");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("另存为 .new 的文件在摘要之外单独成醒目一行，不被计数收掉", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".claude/agents/screenshot-checker.md"), "旧版");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "new");
      const out = log.mock.calls.flat().join("\n");
      expect(warn.mock.calls.flat().join("\n")).toContain("⚠ .claude/agents/screenshot-checker.md 和当前模板不同，新版另存为 .claude/agents/screenshot-checker.md.new");
      expect(out).not.toContain("：写入");
      expect(out).toMatch(/文件  新建 \d+ 个/);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("PROJECT.md 校验失败：摘要行给 ✗，报错单独成一行", async () => {
    const root = nodeRepo();
    installFiles(root, detectProject(root));
    writeFileSync(join(root, ".sandcastle/PROJECT.md"), "人改过");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      expect(log.mock.calls.flat().join("\n")).toContain("校验  PROJECT.md ✗");
      expect(warn.mock.calls.flat().join("\n")).toContain("⚠ PROJECT.md 校验没过：");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("远端是 GitLab：不再打「还没做」的警告，探测摘要照常", async () => {
    const root = nodeRepo();
    execFileSync("git", ["-C", root, "remote", "set-url", "origin", "git@gitlab.com:acme/shop.git"]);
    installFiles(root, detectProject(root));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await onboard(["--no-agent"], root, async () => "keep");
      expect(warn.mock.calls.flat().join("\n")).not.toContain("⚠ 远端是 GitLab");
      expect(warn.mock.calls.flat().join("\n")).not.toContain("the GitLab forge isn't done");
      expect(log.mock.calls.flat().join("\n")).toContain("探测  shop");
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("help 和 README 中英都写上 --verbose", () => {
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    // 中英两份 help 里各出现一次
    // Once in each of the two help texts
    expect((cli.match(/--verbose/g) ?? []).length).toBeGreaterThanOrEqual(2);
    for (const p of ["../README.md", "../README.zh-CN.md"])
      expect(readFileSync(new URL(p, import.meta.url), "utf8")).toMatch(/onboard \[--no-agent\] \[--model[^\n]*\] \[--verbose\]/);
  });

  it("help 和 README 写明 agent 的 stderr 与笔记全文只在 --verbose 打，questions-only 也认 --verbose", () => {
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    // 中英两份 help 里各提到一次 stderr
    // stderr is mentioned once in each of the two help texts
    expect((cli.match(/stderr/g) ?? []).length).toBeGreaterThanOrEqual(2);
    for (const p of ["../README.md", "../README.zh-CN.md"])
      expect(readFileSync(new URL(p, import.meta.url), "utf8")).toMatch(/--questions-only \[--model[^\n]*\] \[--verbose\]/);
  });
});

describe("pyprojectName (#381)", () => {
  it("读 [project] 表的 name，别的表里的 name 不算 / reads name from [project], not from other tables", () => {
    expect(pyprojectName('[project]\nname = "habits"\nversion = "0.1.0"\n')).toBe("habits");
    expect(pyprojectName('[tool.poetry]\nname = "x"\n\n[project]\nversion = "1"\nname = \'y\'\n')).toBe("y");
    expect(pyprojectName('[tool.poetry]\nname = "x"\n')).toBeUndefined();
    expect(pyprojectName(undefined)).toBeUndefined();
  });
});

describe("pyprojectHasDevExtra (#463)", () => {
  it("只认 [project.optional-dependencies] 表里的 dev，别的表和别的组名不算 / only a dev inside [project.optional-dependencies] counts, not other tables or group names", () => {
    expect(pyprojectHasDevExtra('[project.optional-dependencies]\ndev = ["pytest"]\n')).toBe(true);
    expect(pyprojectHasDevExtra('[project.optional-dependencies]\ndev  =  ["pytest"]\n')).toBe(true);
    expect(pyprojectHasDevExtra('[project.optional-dependencies]\ntest = ["pytest"]\n')).toBe(false);
    // 表到下一个 [ 头为止：后面的表里有 dev 也不算 / The table ends at the next [ header: a dev in a later table doesn't count
    expect(pyprojectHasDevExtra('[project.optional-dependencies]\ntest = ["x"]\n\n[tool.uv]\ndev = true\n')).toBe(false);
    // PEP 735 的 [dependency-groups] 是另一回事（#467），不算
    // PEP 735's [dependency-groups] is a different thing (#467) and doesn't count
    expect(pyprojectHasDevExtra('[dependency-groups]\ndev = ["pytest"]\n')).toBe(false);
    expect(pyprojectHasDevExtra("")).toBe(false);
  });
});

describe("pyprojectHasDevGroup (#467)", () => {
  it("只认 [dependency-groups] 表里的 dev，别的表和别的组名不算 / only a dev inside [dependency-groups] counts, not other tables or group names", () => {
    expect(pyprojectHasDevGroup('[dependency-groups]\ndev = ["pytest"]\n')).toBe(true);
    expect(pyprojectHasDevGroup('[dependency-groups]\ndev  =  ["pytest"]\n')).toBe(true);
    expect(pyprojectHasDevGroup('[dependency-groups]\ntest = ["pytest"]\n')).toBe(false);
    // 表到下一个 [ 头为止：后面的表里有 dev 也不算 / The table ends at the next [ header: a dev in a later table doesn't count
    expect(pyprojectHasDevGroup('[dependency-groups]\ntest = ["x"]\n\n[tool.uv]\ndev = true\n')).toBe(false);
    // [project.optional-dependencies] 的 dev 由 pyprojectHasDevExtra 判断，这里不算
    // A dev under [project.optional-dependencies] is pyprojectHasDevExtra's job and doesn't count here
    expect(pyprojectHasDevGroup('[project.optional-dependencies]\ndev = ["pytest"]\n')).toBe(false);
    expect(pyprojectHasDevGroup('[tool.uv]\ndev-dependencies = ["pytest"]\n')).toBe(false);
    expect(pyprojectHasDevGroup("")).toBe(false);
  });
});

describe("isOwnDraft：草稿识别容忍项目事实变化（#388 第 4 项）", () => {
  const facts = detectProject(pythonRepo());
  // 项目升级后改名、提交历史变长：事实变了，草稿还是 onboard 自己的
  // A rename after an upgrade and a longer history: the facts changed, the draft is still onboard's own
  const renamed = { ...facts, name: "ledger-pro", recentCommits: [...facts.recentCommits, "chore: bump"] };
  it("项目名、提交条数变了仍认是自己的草稿 / fact changes still count as the own draft", () => {
    expect(isOwnDraft(projectDocDraft(facts, "zh"), facts, "zh")).toBe(true);
    expect(isOwnDraft(projectDocDraft(facts, "zh"), renamed, "zh")).toBe(true);
    expect(isOwnDraft(projectDocDraft(facts, "en"), { ...facts, name: "ledger-pro" }, "en")).toBe(true);
  });
  it("有服务的项目改名后仍认是自己的草稿 / a project with services still counts after a rename", () => {
    const withSvc = { ...facts, services: ["postgres"] };
    for (const lang of ["zh", "en"] as const) {
      const draft = projectDocDraft(withSvc, lang);
      expect(isOwnDraft(draft, withSvc, lang)).toBe(true);
      expect(isOwnDraft(draft, { ...withSvc, name: "ledger-pro" }, lang)).toBe(true);
    }
  });
  it("章节变了（如后来加了服务）不算，宁可当作人改过 / a different section set (services added later) doesn't count", () => {
    expect(isOwnDraft(projectDocDraft(facts, "zh"), { ...renamed, services: ["postgres"] }, "zh")).toBe(false);
  });
  it("改过事实行、加过行、改过或删过 TODO、动过生成标记都不算 / edited fact lines, added lines, touched TODOs or marker don't count", () => {
    const draft = projectDocDraft(facts, "zh");
    const edited = (change: (lines: string[]) => string[]) => change(draft.split("\n")).join("\n");
    expect(isOwnDraft(edited((ls) => ls.map((l) => (l.startsWith("- 语言：") ? `- 项目语言：${l.slice("- 语言：".length)}` : l))), facts, "zh")).toBe(false);
    expect(isOwnDraft(edited((ls) => [...ls, "- 人自己补的备注"]), facts, "zh")).toBe(false);
    const todos = draft.split("\n").filter((l) => /<!--\s*待补/.test(l));
    expect(todos.length).toBeGreaterThan(0);
    expect(isOwnDraft(edited((ls) => ls.filter((l) => l !== todos[0])), facts, "zh")).toBe(false);
    expect(isOwnDraft(edited((ls) => ls.map((l) => (l === todos[0] ? l.replace("待补", "待填") : l))), facts, "zh")).toBe(false);
    const marker = draft.split("\n").find((l) => l.includes("由 sandpipe onboard 生成")) ?? "";
    expect(marker).not.toBe("");
    expect(isOwnDraft(edited((ls) => ls.map((l) => (l === marker ? "<!-- 人写的说明 -->" : l))), facts, "zh")).toBe(false);
  });
});
