import { describe, expect, it } from "vitest";
import { noisyTestCommands, quietTestCommand } from "../src/test-commands.ts";

describe("quietTestCommand", () => {
  it("vitest 加 --reporter=dot，已有 --reporter 的不重复加", () => {
    expect(quietTestCommand("npx vitest run <file>")).toBe("npx vitest run <file> --reporter=dot");
    expect(quietTestCommand("npx vitest run <file> --reporter=dot")).toBe("npx vitest run <file> --reporter=dot");
    expect(quietTestCommand("npx vitest run --reporter verbose <file>")).toBe("npx vitest run --reporter verbose <file>");
    expect(quietTestCommand("npx vitest run <file> --reporter=verbose")).toBe("npx vitest run <file> --reporter=verbose");
  });

  it("jest 加 --silent，已有的不重复加", () => {
    expect(quietTestCommand("npx jest <file>")).toBe("npx jest <file> --silent");
    expect(quietTestCommand("npx jest <file> --silent")).toBe("npx jest <file> --silent");
  });

  it("pytest 加 -q --tb=line，已有的那一个不重复加", () => {
    expect(quietTestCommand(".venv/bin/pytest <file>")).toBe(".venv/bin/pytest <file> -q --tb=line");
    expect(quietTestCommand("uv run pytest <file>")).toBe("uv run pytest <file> -q --tb=line");
    expect(quietTestCommand("poetry run pytest <file>")).toBe("poetry run pytest <file> -q --tb=line");
    expect(quietTestCommand(".venv/bin/pytest -q <file>")).toBe(".venv/bin/pytest -q <file> --tb=line");
    expect(quietTestCommand(".venv/bin/pytest --tb=short <file>")).toBe(".venv/bin/pytest --tb=short <file> -q");
  });

  it("pytest 已有 -q / --quiet / -v / --verbose 时不再补 -q：--tb 照旧补，两个都有才原样返回", () => {
    expect(quietTestCommand(".venv/bin/pytest --quiet --tb=short <file>")).toBe(".venv/bin/pytest --quiet --tb=short <file>");
    expect(quietTestCommand(".venv/bin/pytest -v --tb=short <file>")).toBe(".venv/bin/pytest -v --tb=short <file>");
    expect(quietTestCommand(".venv/bin/pytest --verbose --tb=short <file>")).toBe(".venv/bin/pytest --verbose --tb=short <file>");
    expect(quietTestCommand(".venv/bin/pytest -vv --tb=short <file>")).toBe(".venv/bin/pytest -vv --tb=short <file>");
    expect(quietTestCommand(".venv/bin/pytest -v <file>")).toBe(".venv/bin/pytest -v <file> --tb=line");
    expect(quietTestCommand(".venv/bin/pytest --quiet <file>")).toBe(".venv/bin/pytest --quiet <file> --tb=line");
  });

  it("含管道、分隔符、重定向或引号的命令原样返回：参数追加到末尾会接进管道后半段，占位符 <file> 的尖括号不算重定向", () => {
    expect(quietTestCommand("npx vitest run <file> | tee /tmp/t.log")).toBe("npx vitest run <file> | tee /tmp/t.log");
    expect(quietTestCommand("pnpm vitest run <file>|cat")).toBe("pnpm vitest run <file>|cat");
    expect(quietTestCommand("npx vitest run <file> || npm run test:jest")).toBe("npx vitest run <file> || npm run test:jest");
    expect(quietTestCommand("npx vitest run <file> && npx jest <file>")).toBe("npx vitest run <file> && npx jest <file>");
    expect(quietTestCommand(".venv/bin/pytest <file> ; ruff check .")).toBe(".venv/bin/pytest <file> ; ruff check .");
    expect(quietTestCommand(".venv/bin/pytest <file>&")).toBe(".venv/bin/pytest <file>&");
    expect(quietTestCommand("npx vitest run <file> > /tmp/t.log")).toBe("npx vitest run <file> > /tmp/t.log");
    expect(quietTestCommand("npx vitest run <file>>out.log")).toBe("npx vitest run <file>>out.log");
    expect(quietTestCommand("npx vitest run <file> 2>&1")).toBe("npx vitest run <file> 2>&1");
    expect(quietTestCommand("npx vitest run <file> < fixtures/in.txt")).toBe("npx vitest run <file> < fixtures/in.txt");
    expect(quietTestCommand("npx vitest run '<file>'")).toBe("npx vitest run '<file>'");
    expect(quietTestCommand('npx vitest run "<file>"')).toBe('npx vitest run "<file>"');
    expect(quietTestCommand("npx vitest run `<file>`")).toBe("npx vitest run `<file>`");
  });

  it("playwright 加 --reporter=line；只认跑测试的调用，install 这类子命令不动", () => {
    expect(quietTestCommand("npx playwright test")).toBe("npx playwright test --reporter=line");
    expect(quietTestCommand("npx playwright test <file>")).toBe("npx playwright test <file> --reporter=line");
    expect(quietTestCommand("npx playwright install")).toBe("npx playwright install");
    expect(quietTestCommand("pnpm exec playwright test <file> --reporter=line")).toBe("pnpm exec playwright test <file> --reporter=line");
  });

  it("npm run 的 script 会吞掉直接跟的参数：先补 -- 再接（npm 会剥掉这个 --）；已有 -- 不重复", () => {
    expect(quietTestCommand("npm run test:jest")).toBe("npm run test:jest -- --silent");
    expect(quietTestCommand("npm run test:jest -- --bail")).toBe("npm run test:jest -- --bail --silent");
  });

  it("pnpm 的参数原样透传（v7 起）：直接接参数，补 -- 反而让 vitest 把参数当操作数丢掉", () => {
    expect(quietTestCommand("pnpm vitest run <file>")).toBe("pnpm vitest run <file> --reporter=dot");
    expect(quietTestCommand("pnpm exec playwright test")).toBe("pnpm exec playwright test --reporter=line");
    expect(quietTestCommand("pnpm run test:jest")).toBe("pnpm run test:jest --silent");
  });

  it("认不出的 runner 原样不动", () => {
    expect(quietTestCommand("npx mocha <file>")).toBe("npx mocha <file>");
    expect(quietTestCommand("npm run test")).toBe("npm run test");
    expect(quietTestCommand("go test ./<package>/ -run <TestName>")).toBe("go test ./<package>/ -run <TestName>");
    expect(quietTestCommand("")).toBe("");
  });

  it("只认命令词：配置文件名不算 runner", () => {
    expect(quietTestCommand("vitest.config.ts")).toBe("vitest.config.ts");
    expect(quietTestCommand("jest.config.js")).toBe("jest.config.js");
    expect(quietTestCommand("pytest.ini")).toBe("pytest.ini");
    expect(quietTestCommand("node_modules/.bin/vitest run <file>")).toBe("node_modules/.bin/vitest run <file> --reporter=dot");
  });

  it("装包命令不是跑测试：install / add / i 后面的 runner 词不算", () => {
    expect(quietTestCommand("pip install pytest")).toBe("pip install pytest");
    expect(quietTestCommand("pnpm add -D vitest")).toBe("pnpm add -D vitest");
    expect(quietTestCommand("npm i -D jest vitest")).toBe("npm i -D jest vitest");
    // 有 && 时整条原样返回（下面的用例）：只装包这一段仍靠 install 词挡住 / With && the whole command returns unchanged (case below); the install-only segment is still blocked by the install word
    expect(quietTestCommand("pip install pytest && pytest <file>")).toBe("pip install pytest && pytest <file>");
  });
});

describe("noisyTestCommands", () => {
  it("抽节正文反引号里的命令，返回认得出 runner 却缺安静参数的那些", () => {
    const section = [
      "- 类型检查：`pnpm typecheck`",
      "- 跑单个测试文件：`npx vitest run <file>`",
      "- e2e：`npx playwright test`",
      "- 已安静的：`npx jest <file> --silent`",
    ].join("\n");
    expect(noisyTestCommands(section)).toEqual(["npx vitest run <file>", "npx playwright test"]);
  });

  it("认不出的 runner 和同一命令重复出现都不算", () => {
    const section = "- `npx mocha <file>`\n- `npm run test`\n- `npx vitest run <file>`\n- `npx vitest run <file>`";
    expect(noisyTestCommands(section)).toEqual(["npx vitest run <file>"]);
  });

  it("没有反引号命令或全是安静写法：空数组", () => {
    expect(noisyTestCommands("没有命令")).toEqual([]);
    expect(noisyTestCommands("- 跑单个测试文件：`npx vitest run <file> --reporter=dot`")).toEqual([]);
  });

  it("配置文件名和装包命令不算测试命令", () => {
    const section = "- 配置在 `vitest.config.ts`、`jest.config.js`、`pytest.ini`；装 `pip install pytest`、`pnpm add -D vitest`";
    expect(noisyTestCommands(section)).toEqual([]);
  });

  it("反引号里只有工具名一个词的不算命令（人提工具名不提写法时不误报）", () => {
    const section = "- 单测用 `vitest`，也有项目用 `jest`；Python 侧是 `pytest`";
    expect(noisyTestCommands(section)).toEqual([]);
  });
});
