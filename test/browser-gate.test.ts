// test/browser-gate.test.ts —— 浏览器验收作为自动合并的硬条件（`src/browser-gate.ts`，纯函数）：
// 哪些改动算改了页面、浏览器验收缺什么（返回问题数组，缺哪个报哪个）、合并前的结论（留不留 PR、原因）。
import { describe, expect, it } from "vitest";
import {
  browserProblems, browserSetupWarning, browserStale, browserVerdict, pageFiles, rebasePageHits, ticketHasBrowserCheck,
  withBrowser, type AcceptBrowser,
} from "../src/browser-gate.ts";
import type { AcceptVerdict } from "../src/re-review.ts";
import { messages } from "../src/i18n.ts";
import { setTermLanguage } from "../src/term.ts";

const zh = messages("zh");
const en = messages("en");

const result = ["# 浏览器验收", "", "图例：✅ 通过 ❌ 没过 ⚠ 有疑问", "", "- ✅ 登录后看到客户列表（list.png）", "- ✅ 新建客户成功（new.png）"].join("\n");
const ok = { result, shots: ["/tmp/x/list.png", "/tmp/x/new.png"] };
const pass = ["- ✅ 登录后看到客户列表：list.png 里有三行客户", "- ✅ 新建客户成功：new.png 顶部有成功提示"].join("\n");
/** 验收结论夹具。 / An acceptance-verdict fixture. */
const av = (over: Partial<AcceptVerdict> = {}): AcceptVerdict => ({ verdict: "merge", report: "报告正文", ...over });
/** 全部通过的浏览器验收产物。 / Browser-check artifacts that all pass. */
const browserOk: AcceptBrowser = { check: ok, tags: ["done"], verdict: pass, stale: [] };

describe("pageFiles：diff 里命中 browser.pagePaths 的文件", () => {
  it("挑出命中任一正则的文件", () => {
    expect(pageFiles(["src/app/page.tsx", "src/db.ts", "styles/a.css"], [/\.tsx$/, /\.css$/])).toEqual(["src/app/page.tsx", "styles/a.css"]);
  });
  it("没配 pagePaths 时一个都不算", () => {
    expect(pageFiles(["src/app/page.tsx"], [])).toEqual([]);
  });
  it("带 g 标志的正则反复用也不漏判", () => {
    const g = /\.tsx$/g;
    expect(pageFiles(["a.tsx", "b.tsx", "c.tsx"], [g])).toEqual(["a.tsx", "b.tsx", "c.tsx"]);
  });
});

describe("browserStale：验收之后的改动有没有碰页面", () => {
  const pages = [/\.tsx$/];
  it("命中页面：返回命中的文件", () => {
    expect(browserStale(["src/app/page.tsx", "src/db.ts"], pages)).toEqual(["src/app/page.tsx"]);
  });
  it("没命中：空数组", () => {
    expect(browserStale(["src/db.ts"], pages)).toEqual([]);
  });
  it("取不到 diff：unknown（fail-closed）", () => {
    expect(browserStale(undefined, pages)).toBe("unknown");
  });
});

describe("rebasePageHits：rebase 解冲突改到的页面", () => {
  const pages = [/\.tsx$/];
  it("冲突文件是页面：算", () => {
    expect(rebasePageHits(["src/app/page.tsx", "src/db.ts"], ["src/app/page.tsx"], ["src/app/page.tsx"], pages)).toEqual(["src/app/page.tsx"]);
  });
  it("解冲突后新出现的页面文件：算", () => {
    expect(rebasePageHits(["src/db.ts"], ["src/db.ts"], ["src/db.ts", "src/app/new.tsx"], pages)).toEqual(["src/app/new.tsx"]);
  });
  it("rebase 前已有、也没冲突的页面不算", () => {
    expect(rebasePageHits(["src/db.ts"], ["src/db.ts", "src/app/page.tsx"], ["src/db.ts", "src/app/page.tsx"], pages)).toEqual([]);
  });
  it("冲突文件与新文件重合时去重", () => {
    expect(rebasePageHits(["a.tsx"], [], ["a.tsx"], pages)).toEqual(["a.tsx"]);
  });
  it("before 或 after 取不到：unknown", () => {
    expect(rebasePageHits(["a.tsx"], undefined, ["a.tsx"], pages)).toBe("unknown");
    expect(rebasePageHits(["a.tsx"], ["a.tsx"], undefined, pages)).toBe("unknown");
  });
});

describe("browserProblems：浏览器验收缺什么", () => {
  it("全部满足：无问题", () => {
    expect(browserProblems(ok, "done", zh, undefined, pass)).toEqual([]);
  });
  it("没有 .browser-check/：说清是改了页面但没做浏览器验收", () => {
    expect(browserProblems(undefined, "missing", zh)).toEqual(["改了页面但没做浏览器验收（worktree 里没有 `.browser-check/`）"]);
  });
  it("没有截图", () => {
    expect(browserProblems({ result: "- ✅ 页面正常", shots: [] }, "done", zh, undefined, pass)).toEqual(["没有截图"]);
  });
  it("RESULT.md 缺失", () => {
    expect(browserProblems({ shots: ok.shots }, "done", zh, undefined, pass)).toEqual(["没有 RESULT.md"]);
  });
  it("列表行有 ❌（图例行不算）", () => {
    const md = `${result}\n- ❌ 删除客户报错`;
    expect(browserProblems({ ...ok, result: md }, "done", zh, undefined, pass)).toEqual(["RESULT.md 有没通过的项（❌ / ⚠ / 未验）：「- ❌ 删除客户报错」"]);
  });
  it("列表行写了未验", () => {
    const md = `${result}\n- 未验 导出功能`;
    expect(browserProblems({ ...ok, result: md }, "done", zh, undefined, pass)).toEqual(["RESULT.md 有没通过的项（❌ / ⚠ / 未验）：「- 未验 导出功能」"]);
  });
  it("表格行有 ⚠（带 U+FE0F 的也算）", () => {
    const md = `${result}\n| 导出 | ⚠️ 文件名乱码 |`;
    expect(browserProblems({ ...ok, result: md }, "done", zh, undefined, pass)).toEqual(["RESULT.md 有没通过的项（❌ / ⚠ / 未验）：「| 导出 | ⚠️ 文件名乱码 |」"]);
  });
  it("编号列表行有 ❌", () => {
    expect(browserProblems({ ...ok, result: `${result}\n1. ❌ 保存失败` }, "done", zh, undefined, pass)).toHaveLength(1);
  });
  it("引用的截图不存在", () => {
    const md = `${result}\n- ✅ 编辑客户（edit.png、EDIT2.JPG）`;
    expect(browserProblems({ ...ok, result: md }, "done", zh, undefined, pass)).toEqual(["RESULT.md 引用的截图不存在：edit.png、EDIT2.JPG"]);
  });
  it("中文文件名的截图完整提取，不从中文字符后截断（#763）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 完工列表（03-完工1张tooFew.png）", "- ✅ Timeline（05-完工后Timeline.png）"].join("\n");
    expect(
      browserProblems(
        { result: md, shots: ["/tmp/x/03-完工1张tooFew.png", "/tmp/x/05-完工后Timeline.png"] },
        "done", zh, undefined, pass,
      ),
    ).toEqual([]);
  });
  it("真缺中文名截图时，报出完整名字而不是截断后的（#763）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 完工列表（03-完工1张tooFew.png）"].join("\n");
    expect(
      browserProblems({ result: md, shots: ["/tmp/x/05-完工后Timeline.png"] }, "done", zh, undefined, pass),
    ).toEqual(["RESULT.md 引用的截图不存在：03-完工1张tooFew.png"]);
  });
  it("正文紧贴文件名的文字被吞进 token 时，以已有截图名结尾也算存在（#763）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 截图见03-完工.png"].join("\n");
    expect(browserProblems({ result: md, shots: ["/tmp/x/03-完工.png"] }, "done", zh, undefined, pass)).toEqual([]);
  });
  it("ASCII 文件名不走后缀匹配：a.png 在、引用 home-a.png 仍报缺（#763）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 首页截图 home-a.png"].join("\n");
    expect(browserProblems({ result: md, shots: ["/tmp/x/a.png"] }, "done", zh, undefined, pass)).toEqual([
      "RESULT.md 引用的截图不存在：home-a.png",
    ]);
  });
  it("后缀匹配不比旧 ASCII 正则宽：完工1.png 在旧正则下取出 1.png，1.png 在时同样算存在（#763）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 完工1.png"].join("\n");
    expect(browserProblems({ result: md, shots: ["/tmp/x/1.png"] }, "done", zh, undefined, pass)).toEqual([]);
  });
  it("后缀匹配只认非 ASCII 字符边界，代理对字符前缀也算（#763）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 𠀀x.png"].join("\n");
    expect(browserProblems({ result: md, shots: ["/tmp/x/x.png"] }, "done", zh, undefined, pass)).toEqual([]);
  });
  it("空主名文件（整个名字就是 .png）不算已有截图：.png 在、引用 03-完工.png 仍报缺（#798）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 03-完工.png"].join("\n");
    expect(
      browserProblems({ result: md, shots: ["/tmp/x/.png", "/tmp/x/01-a.png"] }, "done", zh, undefined, pass),
    ).toEqual(["RESULT.md 引用的截图不存在：03-完工.png"]);
  });
  it("目录里只有空主名的 .png 时算没有截图（#798）", () => {
    expect(browserProblems({ result: "- ✅ 页面正常", shots: ["/tmp/x/.png"] }, "done", zh, undefined, pass)).toEqual([
      "没有截图",
    ]);
  });
  it("中文主名不走后缀匹配：列表.png 在、引用 02-客户列表.png 仍报缺（#798）", () => {
    const md = ["# 浏览器验收", "", "- ✅ 02-客户列表.png"].join("\n");
    expect(browserProblems({ result: md, shots: ["/tmp/x/列表.png"] }, "done", zh, undefined, pass)).toEqual([
      "RESULT.md 引用的截图不存在：02-客户列表.png",
    ]);
  });
  it("RESULT.md 与文件名的 Unicode 正规化形式不一致时不误报（两边都 NFC，#763）", () => {
    const nfc = "café-列表.png";
    const nfd = "cafe\u0301-列表.png";
    expect(nfd).not.toBe(nfc); // 两个字符串确实不同，避免用例空转 / the two strings really differ, or the case proves nothing
    const mdNfd = `# 浏览器验收\n\n- ✅ 客户列表（${nfd}）`;
    const mdNfc = `# 浏览器验收\n\n- ✅ 客户列表（${nfc}）`;
    // 正文 NFD、文件名 NFC；反向同理 / text NFD with an NFC filename, and the other way round
    expect(browserProblems({ result: mdNfd, shots: [`/tmp/x/${nfc}`] }, "done", zh, undefined, pass)).toEqual([]);
    expect(browserProblems({ result: mdNfc, shots: [`/tmp/x/${nfd}`] }, "done", zh, undefined, pass)).toEqual([]);
  });
  it("review 的 browser-check 不是 done", () => {
    expect(browserProblems(ok, "missing", zh)).toEqual(["review 的 browser-check 是 `missing`，不是 done"]);
    expect(browserProblems(ok, undefined, zh)).toEqual(["review 没有给出 browser-check（要求是 done）"]);
  });
  it("review 给了 done 但没有逐条的 browser-verdict（缺失或空白）", () => {
    expect(browserProblems(ok, "done", zh)).toEqual(["review 给了 browser-check done，但没有逐条的 browser-verdict"]);
    expect(browserProblems(ok, "done", zh, undefined, "  \n ")).toEqual(["review 给了 browser-check done，但没有逐条的 browser-verdict"]);
  });
  it("评审逐条结论里有 ❌ / ❓：即使 RESULT.md 全 ✅ 也报，列出这些行", () => {
    expect(browserProblems(ok, "done", zh, undefined, `${pass}\n- ❌ 删除客户：del.png 里还是旧数据`)).toEqual([
      "评审自己看截图有没通过的步骤：「- ❌ 删除客户：del.png 里还是旧数据」",
    ]);
    expect(browserProblems(ok, "done", zh, undefined, `${pass}\n  ❓ 导出：没有截图`)).toEqual([
      "评审自己看截图有没通过的步骤：「❓ 导出：没有截图」",
    ]);
    expect(browserProblems(ok, "done", zh, undefined, `* ❌ 甲\n2. ❓ 乙\n- ✅ 丙（之前有 ❌，已修好）`)).toEqual([
      "评审自己看截图有没通过的步骤：「* ❌ 甲」、「2. ❓ 乙」",
    ]);
  });
  it("逐条结论全 ✅：无问题", () => {
    expect(browserProblems(ok, "done", zh, undefined, pass)).toEqual([]);
  });
  it("browser-check 不是 done 时不另报 verdict", () => {
    expect(browserProblems(ok, "missing", zh)).toEqual(["review 的 browser-check 是 `missing`，不是 done"]);
    expect(browserProblems(ok, "missing", zh, undefined, "- ❌ 没过")).toHaveLength(1);
  });
  it("几个问题同时出现时逐条报", () => {
    expect(browserProblems({ shots: [] }, "none", zh)).toHaveLength(3);
  });
});

describe("browserVerdict：合并前的结论", () => {
  it("没改页面：不挡", () => {
    expect(browserVerdict({ pages: false, hasBrowser: false }, zh)).toEqual({});
    expect(browserVerdict({ pages: false, hasBrowser: true }, zh)).toEqual({});
  });
  it("改了页面、全部满足：不挡", () => {
    expect(browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done", verdict: pass }, zh)).toEqual({});
  });
  it("透传评审的逐条结论：有 ❌ 时挡", () => {
    const { block } = browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done", verdict: "- ❌ 保存：报错" }, zh);
    expect(block).toContain("评审自己看截图有没通过的步骤：「- ❌ 保存：报错」");
    expect(browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done" }, zh).block).toContain("没有逐条的 browser-verdict");
  });
  it("改了页面、有问题：原因逐条写缺什么", () => {
    const { block } = browserVerdict({ pages: true, hasBrowser: true, browser: { result: "- ✅ 页面正常", shots: [] }, tag: "missing" }, zh);
    expect(block).toContain("没有截图；review 的 browser-check 是 `missing`");
    expect(block).toMatch(/^改了页面，浏览器验收不满足自动合并的条件/);
  });
  it("验收之后又改了页面：挡，原因里带文件名", () => {
    const { block } = browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done", verdict: pass, stale: ["src/app/page.tsx", "src/b.tsx"] }, zh);
    expect(block).toContain("验收之后 revise / fix 改了页面，截图已过期");
    expect(block).toContain("src/app/page.tsx、src/b.tsx");
  });
  it("取不到验收时的提交或之后的 diff：按过期挡", () => {
    const { block } = browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done", verdict: pass, stale: "unknown" }, zh);
    expect(block).toContain("无法判断截图是否过期");
  });
  it("验收之后的改动没碰页面：照常有效", () => {
    expect(browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done", verdict: pass, stale: [] }, zh)).toEqual({});
  });
  it("没有 .browser-check/ 时 stale 不另报", () => {
    const { block } = browserVerdict({ pages: true, hasBrowser: true, tag: "done", verdict: pass, stale: "unknown" }, zh);
    expect(block).not.toContain("过期");
  });
  it("改了页面但没配浏览器验收：留 PR 并给补法", () => {
    const { block } = browserVerdict({ pages: true, hasBrowser: false, browser: ok, tag: "done", verdict: pass }, zh);
    expect(block).toContain("改了页面、本项目没配浏览器验收");
    expect(block).toContain("onboard");
    expect(block).toContain("## 浏览器验收");
  });
});

describe("withBrowser：验收结论接浏览器验收判定（#752）", () => {
  it("没碰到前端：结论原样返回，不加节", () => {
    const v = av();
    expect(withBrowser(v, { pages: false, hasBrowser: false }, zh)).toBe(v);
    expect(withBrowser(v, { pages: false, hasBrowser: true, browser: { envError: "dev server 起不来" } }, zh)).toBe(v);
  });
  it("碰到前端、产物齐全全过：结论不变、不加节", () => {
    const v = av();
    expect(withBrowser(v, { pages: true, hasBrowser: true, browser: browserOk }, zh)).toBe(v);
  });
  it("PROJECT.md 没有「浏览器验收」节：留给人，报告带节、结论句和补法条目", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: false, browser: browserOk }, zh);
    expect(out.verdict).toBe("human");
    expect(out.report).toContain("### 浏览器验收");
    expect(out.report).toContain("浏览器验收没法判定");
    expect(out.report).toContain("没有「浏览器验收」一节");
    expect(out.report).toContain("报告正文");
  });
  it("环境起不来：留给人，条目是 envError 文本且截到 200 字", () => {
    // 带序号让 200 字之后的尾巴不是开头某段的重复，not.toContain 才截得住。 / Numbered segments keep the tail past 200 chars from repeating an earlier stretch, so not.toContain can actually catch it.
    const err = [...Array(40)].map((_, i) => `第${i}次连接数据库超时。`).join("");
    const out = withBrowser(av(), { pages: true, hasBrowser: true, browser: { envError: err } }, zh);
    expect(out.verdict).toBe("human");
    expect(out.report).toContain(err.slice(0, 200));
    expect(out.report).not.toContain(err.slice(200));
  });
  it("会话没交浏览器验收产物：留给人，条目说没做浏览器验收", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: true }, zh);
    expect(out.verdict).toBe("human");
    expect(out.report).toContain("改了页面但没做浏览器验收");
  });
  it("产物不全（没截图 / 没 RESULT / 没标签 / 没逐条结论）：留给人", () => {
    const h = (browser: AcceptBrowser) => withBrowser(av(), { pages: true, hasBrowser: true, browser }, zh);
    expect(h({ check: { result, shots: [] }, tags: ["done"], verdict: pass, stale: [] }).verdict).toBe("human");
    expect(h({ check: { shots: ok.shots }, tags: ["done"], verdict: pass, stale: [] }).verdict).toBe("human");
    expect(h({ check: ok, verdict: pass, stale: [] }).verdict).toBe("human");
    expect(h({ check: ok, tags: [], verdict: pass, stale: [] }).verdict).toBe("human");
    expect(h({ check: ok, tags: ["done"], stale: [] }).verdict).toBe("human");
  });
  it("多个标签值不一致：留给人；唯一值不是 done 也留给人", () => {
    const inconsistent = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, tags: ["done", "missing"] } }, zh);
    expect(inconsistent.verdict).toBe("human");
    expect(inconsistent.report).toContain("review 没有给出 browser-check");
    const notDone = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, tags: ["missing"] } }, zh);
    expect(notDone.verdict).toBe("human");
    expect(notDone.report).toContain("review 的 browser-check 是 `missing`，不是 done");
  });
  it("RESULT 引用的截图不存在：产物不全，留给人（decided 第 1 条）", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: true, browser: { check: { ...ok, result: `${result}\n- ✅ 编辑客户（edit.png）` }, tags: ["done"], verdict: pass, stale: [] } }, zh);
    expect(out.verdict).toBe("human");
    expect(out.report).toContain("RESULT.md 引用的截图不存在：edit.png");
  });
  it("RESULT.md 有 ❌：打回", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: true, browser: { check: { ...ok, result: `${result}\n- ❌ 删除客户报错` }, tags: ["done"], verdict: pass, stale: [] } }, zh);
    expect(out.verdict).toBe("revise");
    expect(out.report).toContain("浏览器验收没通过");
    expect(out.report).toContain("RESULT.md 有没通过的项");
  });
  it("截图过期（stale 命中或 unknown）：打回", () => {
    const hit = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, stale: ["src/app/page.tsx"] } }, zh);
    expect(hit.verdict).toBe("revise");
    expect(hit.report).toContain("截图已过期");
    expect(hit.report).toContain("src/app/page.tsx");
    const unknown = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, stale: "unknown" } }, zh);
    expect(unknown.verdict).toBe("revise");
    expect(unknown.report).toContain("无法判断截图是否过期");
  });
  it("打回时列出落盘截图路径：截掉宿主机前缀、保留 .sandcastle/artifacts/ 前缀", () => {
    const shots = ["/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/01-列表.png", "/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/02-新建.png"];
    const out = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, stale: ["src/app/page.tsx"], check: { ...ok, shots } } }, zh);
    expect(out.verdict).toBe("revise");
    expect(out.report).toContain("截图（本地产物）：");
    expect(out.report).toContain("- `.sandcastle/artifacts/pr-7/abc123/1/01-列表.png`");
    expect(out.report).toContain("- `.sandcastle/artifacts/pr-7/abc123/1/02-新建.png`");
    // 宿主机绝对路径的前缀（可能含用户名）不进报告。 / The host's absolute-path prefix (it may carry a username) never reaches the report.
    expect(out.report).not.toContain("/home/u/proj");
  });
  it("留给人时也列出落盘截图路径", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: false, browser: { ...browserOk, check: { ...ok, shots: ["/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/01-列表.png"] } } }, zh);
    expect(out.verdict).toBe("human");
    expect(out.report).toContain("截图（本地产物）：");
    expect(out.report).toContain("- `.sandcastle/artifacts/pr-7/abc123/1/01-列表.png`");
    expect(out.report).not.toContain("/home/u/proj");
  });
  it("可疑的截图路径不列（空格、反引号、换行、非法扩展名、不含 artifacts 段）", () => {
    const shots = [
      "/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/好.png", // 合法（Unicode 文件名）：列出 / fine (a Unicode name): listed
      "/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/a b.png", // 文件名带空格 / a name with a space
      "/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/x`y.png", // 文件名带反引号 / a name with a backtick
      "/home/u/proj/.sandcastle/artifacts/pr-7/ab`c/1/x.png", // 相对路径带反引号（文件名干净） / a relative path with a backtick (clean file name)
      `/home/u/proj/.sandcastle/artifacts/pr-7\nabc/1/x.png`, // 相对路径带换行（文件名干净） / a relative path with a newline (clean file name)
      "/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/a.webp", // 扩展名不在白名单 / an extension outside the allowlist
      "/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/a.PNG", // 扩展名区分大小写 / the extension is case-sensitive
      "/tmp/x/list.png", // 不含 artifacts 段 / no artifacts segment
    ];
    const out = withBrowser(av(), { pages: true, hasBrowser: false, browser: { ...browserOk, check: { ...ok, shots } } }, zh);
    expect(out.report).toContain("- `.sandcastle/artifacts/pr-7/abc123/1/好.png`");
    expect(out.report).not.toContain("a b.png");
    expect(out.report).not.toContain("x`y.png");
    // 反引号会截断报告里包路径的反引号、换行会截断列表行，只查文件名不够。 / A backtick would end the report's own backtick span and a newline
    // would end the list line, so checking the file name alone isn't enough.
    expect(out.report).not.toContain("ab`c");
    expect(out.report).not.toContain("pr-7\nabc");
    expect(out.report).not.toContain("p\nath.png");
    expect(out.report).not.toContain("a.webp");
    expect(out.report).not.toContain("a.PNG");
    expect(out.report).not.toContain("/tmp/x/list.png");
  });
  it("Windows 反斜杠路径先统一成 / 再定位 artifacts 段", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: false, browser: { ...browserOk, check: { ...ok, shots: ["C:\\home\\u\\proj\\.sandcastle\\artifacts\\pr-7\\abc123\\1\\win.png"] } } }, zh);
    expect(out.report).toContain("- `.sandcastle/artifacts/pr-7/abc123/1/win.png`");
  });
  it("没有截图（shots 为空或全被过滤）不加截图小段", () => {
    const none = withBrowser(av(), { pages: true, hasBrowser: false, browser: { ...browserOk, check: { ...ok, shots: [] } } }, zh);
    expect(none.report).not.toContain("截图（本地产物）");
    const allFiltered = withBrowser(av(), { pages: true, hasBrowser: false, browser: { ...browserOk, check: { ...ok, shots: ["/tmp/x/list.png"] } } }, zh);
    expect(allFiltered.report).not.toContain("截图（本地产物）");
  });
  it("全过时不加截图小段：结论不变、不加节", () => {
    const v = av();
    // shots 对得上 RESULT 引用的文件名，产物才算齐全。 / shots must match the file names RESULT references for the artifacts to count as complete.
    const browser = { ...browserOk, check: { ...ok, shots: ["/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/list.png", "/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/new.png"] } };
    expect(withBrowser(v, { pages: true, hasBrowser: true, browser }, zh)).toBe(v);
  });
  it("评审逐条结论有 ❌ / ❓：打回", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, verdict: `${pass}\n- ❓ 导出：没有截图` } }, zh);
    expect(out.verdict).toBe("revise");
    expect(out.report).toContain("评审自己看截图有没通过的步骤");
  });
  it("同时命中打回与留给人：取打回（decided 第 3 条）", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: true, browser: { check: { result, shots: [] }, tags: ["done"], verdict: pass, stale: ["a.tsx"] } }, zh);
    expect(out.verdict).toBe("revise");
  });
  it("会话给的 revise / human 不被抬成 merge；浏览器判 human 只把 merge 改成 human", () => {
    expect(withBrowser(av({ verdict: "revise" }), { pages: true, hasBrowser: true }, zh).verdict).toBe("revise");
    expect(withBrowser(av({ verdict: "human" }), { pages: true, hasBrowser: true }, zh).verdict).toBe("human");
    expect(withBrowser(av({ verdict: "revise" }), { pages: true, hasBrowser: true, browser: { ...browserOk, stale: "unknown" } }, zh).verdict).toBe("revise");
    expect(withBrowser(av({ verdict: "human" }), { pages: true, hasBrowser: true, browser: { ...browserOk, stale: "unknown" } }, zh).verdict).toBe("revise");
  });
  it("humanMerge 保留", () => {
    const out = withBrowser(av({ humanMerge: ["package.json"] }), { pages: true, hasBrowser: true }, zh);
    expect(out.verdict).toBe("human");
    expect(out.humanMerge).toEqual(["package.json"]);
  });
});

describe("英文文案", () => {
  it("问题与原因都是英文", () => {
    expect(browserProblems(undefined, "missing", en)).toEqual(["pages changed but no browser check was done (no `.browser-check/` in the worktree)"]);
    expect(browserProblems({ shots: [] }, "done", en, undefined, pass)).toEqual(["no screenshots", "no RESULT.md"]);
    expect(browserVerdict({ pages: true, hasBrowser: false }, en).block).toContain("## Browser check");
    expect(browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "none" }, en).block).toMatch(/^Pages changed/);
    expect(browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done", verdict: pass, stale: ["a.tsx"] }, en).block).toContain("screenshots are out of date: a.tsx");
    expect(browserVerdict({ pages: true, hasBrowser: true, browser: ok, tag: "done", verdict: pass, stale: "unknown" }, en).block).toContain("can't tell whether the screenshots are out of date");
    expect(browserProblems(ok, "done", en)).toEqual(["the review said browser-check done but gave no per-step browser-verdict"]);
    expect(browserProblems(ok, "done", en, undefined, "- ❓ export")).toEqual(["the reviewer's own look at the screenshots found failing steps: “- ❓ export”"]);
    expect(en.reasonBrowserStaleAfterRebase("`a.tsx`")).toContain("`a.tsx`");
    expect(en.reasonBrowserStaleAfterRebase(undefined)).toContain("couldn't read the diff");
    expect(zh.reasonBrowserStaleAfterRebase(undefined)).toContain("取不到");
  });
  it("withBrowser 的结论与条目也是英文（节标题只用中文）", () => {
    const out = withBrowser(av(), { pages: true, hasBrowser: true }, en);
    expect(out.verdict).toBe("human");
    expect(out.report).toContain("### 浏览器验收");
    expect(out.report).toContain("left for a human");
    expect(out.report).toContain("no browser check was done");
    const noConfig = withBrowser(av(), { pages: true, hasBrowser: false, browser: browserOk }, en);
    expect(noConfig.report).toContain("No browser check configured");
    const revise = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, stale: "unknown" } }, en);
    expect(revise.report).toContain("sent back");
    expect(revise.report).toContain("can't tell whether the screenshots are out of date");
    const shots = withBrowser(av(), { pages: true, hasBrowser: true, browser: { ...browserOk, stale: "unknown", check: { ...ok, shots: ["/home/u/proj/.sandcastle/artifacts/pr-7/abc123/1/list.png"] } } }, en);
    expect(shots.report).toContain("Screenshots (local artifacts):");
    expect(shots.report).toContain("- `.sandcastle/artifacts/pr-7/abc123/1/list.png`");
  });
});

describe("ticketHasBrowserCheck：议题正文有没有 Browser check", () => {
  it("实现指引里的列表项算", () => {
    expect(ticketHasBrowserCheck("## Implementation guide\n- **Change**: `a.ts`\n- **Browser check**：以管理员打开 /customers，应看到列表")).toBe(true);
  });
  it("没有这一项不算；只提到 browser check 字样也不算", () => {
    expect(ticketHasBrowserCheck("## Implementation guide\n- **Change**: `a.ts`\n后面再做 browser check")).toBe(false);
  });
});

describe("browserSetupWarning：项目有页面却没配浏览器验收", () => {
  it("中文：说明后果，给两种补法和文档路径", () => {
    setTermLanguage("zh", {});
    const w = browserSetupWarning("docs/config.zh-CN.md");
    expect(w).toContain("PROJECT.md 没有「浏览器验收」");
    expect(w).toContain("改页面的议题会留给人看");
    expect(w).toContain("onboard");
    expect(w).toContain("## 浏览器验收");
    expect(w).toContain("docs/config.zh-CN.md");
  });
  it("英文", () => {
    setTermLanguage("en", {});
    const w = browserSetupWarning("docs/config.md");
    expect(w).toContain("no Browser check section");
    expect(w).toContain("onboard");
    expect(w).toContain("## Browser check");
    expect(w).toContain("docs/config.md");
  });
});
