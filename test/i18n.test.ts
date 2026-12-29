// 语言开关（项目配置 language）：脚本写到平台上的文字和 agent 的固定格式都跟着变，中文是默认。
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { githubForge } from "../src/forges/github.ts";
import { flakyTickets } from "../src/guide.ts";
import { messages } from "../src/i18n.ts";
import { usageTable } from "../src/models.ts";
import { acceptanceSection, checkAcceptanceNotes } from "../src/pr-body.ts";
import { DEFAULT_LABELS, defaultTexts, resolveProject } from "../src/profile.ts";
import { parseProjectDoc, PROMPT_NAMES, renderPrompts } from "../src/project-doc.ts";
import { formatChecks } from "../src/doctor.ts";
import { envLanguage, setTermLanguage, t, termLanguage } from "../src/term.ts";

const en = messages("en");
const enNotes = "### What changed\n\nAdds a flag.\n\n### How to verify\n\n1. Run it → prints the version\n\n### Result\n\nDone.";

const render = (language?: "zh" | "en") => {
  const files = renderPrompts({
    doc: parseProjectDoc(["## 概况", "x", "## 开发命令", "`make`", "## 测试", "`make test`", "## 提交", "英文"].join("\n")),
    forgeGuide: githubForge(() => "").agentGuide(),
    labels: DEFAULT_LABELS,
    dir: mkdtempSync(join(tmpdir(), "sc-i18n-")),
    language,
  });
  return Object.fromEntries(PROMPT_NAMES.map((n) => [n, readFileSync(files[n], "utf8")]));
};

describe("language", () => {
  it("默认中文", () => {
    expect(resolveProject({ install: { onSandboxReady: "true" }, isolation: { env: () => ({}) }, gate: { script: () => "true", testFile: /x/ } } as never).language).toBe("zh");
    expect(checkAcceptanceNotes(undefined)).toEqual(["文件不存在"]);
  });

  it("英文：验收说明按英文小标题检查，中文小标题不算", () => {
    expect(checkAcceptanceNotes(enNotes, en)).toEqual([]);
    expect(checkAcceptanceNotes("### 做了什么\n### 怎么验证\n1. x\n### 最终效果", en)).toHaveLength(3);
    expect(acceptanceSection("b", enNotes, { pageChanged: false, m: en })).toMatch(/^### Setup\n\n`git checkout b` \(no page changes/);
    expect(acceptanceSection("b", enNotes, { pageChanged: true, m: en })).toContain("the project has no setup steps configured");
  });

  it("英文：用量表、偶发失败议题标题、默认新建议题正文", () => {
    expect(usageTable([], en)).toBe("(no usage recorded)");
    expect(flakyTickets(["t/a.py", "t/b.py"], "", [], /\S+\.py/, en).map((t) => t.title)).toEqual(["Flaky test: t/a.py", "Flaky test: t/b.py"]);
    expect(flakyTickets(["t/a.py"], "", [{ number: 7, title: "Flaky test: t/a.py", body: "" }], /\S+\.py/, en)[0]!.existing).toBe(7);
    expect(en.duplicateOf("41")).toContain("#41");
    const texts = defaultTexts("en");
    expect(texts.flakyIssueBody({ files: ["t/a.py"], seen: "s", env: "e", prior: "", summary: "x" })).toContain("## How to fix");
    expect(texts.revisePrompt({ issueId: "1", branch: "b", title: "t", viewIssue: "v", items: "i" })).toMatch(/^Output language: .*English/);
    expect(defaultTexts("zh").revisePrompt({ issueId: "1", branch: "b", title: "t", viewIssue: "v", items: "i" })).not.toMatch(/Output language/);
  });

  it("提示词：开头是输出语言规则，验收说明小标题按语言填", () => {
    const zh = render();
    const english = render("en");
    for (const name of PROMPT_NAMES) {
      expect(zh[name]).toMatch(/^输出语言：/);
      expect(english[name]).toMatch(/^Output language: /);
    }
    expect(zh.implement).toContain("`### 做了什么`");
    expect(english.implement).toContain("`### What changed`");
    expect(english.review).toContain("`### How to verify`");
  });
});

describe("PROJECT.md 英文标题", () => {
  const en = ["## Overview", "x", "## Commands", "`make`", "## Testing", "`make test`", "## Commits", "English"];
  it("英文标题和中文标题解析成同一组章节", () => {
    const doc = parseProjectDoc([...en, "## Browser check", "open it"].join("\n"));
    expect(doc.overview).toBe("x");
    expect(doc.commit).toBe("English");
    expect(doc.hasBrowser).toBe(true);
  });
  it("同一节用中英文各写一次算重复；不认识的标题报错", () => {
    expect(() => parseProjectDoc([...en, "## 概况", "y"].join("\n"))).toThrow(/写了两次/);
    expect(() => parseProjectDoc([...en, "## Overveiw", "y"].join("\n"))).toThrow(/不认识的章节「Overveiw」/);
  });
});

describe("终端语言 / terminal language", () => {
  it("环境默认：SANDPIPE_LANG 优先，其次 LANG 以 zh 开头算中文，其余英文", () => {
    expect(envLanguage({ SANDPIPE_LANG: "en", LANG: "zh_CN.UTF-8" })).toBe("en");
    expect(envLanguage({ LANG: "zh_CN.UTF-8" })).toBe("zh");
    expect(envLanguage({ LC_ALL: "en_US.UTF-8", LANG: "zh_CN.UTF-8" })).toBe("en");
    expect(envLanguage({ LANG: "C.UTF-8" })).toBe("en");
    expect(envLanguage({})).toBe("en");
  });

  it("读到项目配置后跟项目语言；设了 SANDPIPE_LANG 时不跟", () => {
    try {
      setTermLanguage("en", {});
      expect(termLanguage()).toBe("en");
      expect(formatChecks([{ name: "Config", level: "fail", detail: "x", fix: "y" }])).toBe("✗ Config: x\n    → y");
      setTermLanguage("en", { SANDPIPE_LANG: "zh" });
      expect(t("中", "en")).toBe("中");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("英文分钟数单复数 / minute pluralization", () => {
  it("reasonChecksTimeout 写 1 minute、2 minutes", () => {
    expect(en.reasonChecksTimeout("- x", 1)).toContain("after 1 minute,");
    expect(en.reasonChecksTimeout("- x", 2)).toContain("after 2 minutes,");
    // #1099：超时原因补一句「可能没有可用的 Runner」（无条件附上、措辞中性），中英都有
    // #1099: the timeout reason gains a "no available runner" sentence (added unconditionally, worded neutrally), in both languages
    const zh = messages("zh");
    expect(zh.reasonChecksTimeout("- x", 2)).toContain("可能没有可用的 Runner");
    expect(zh.reasonChecksTimeout("- x", 2)).toContain("sandpipe runner setup");
    expect(en.reasonChecksTimeout("- x", 2)).toContain("no available runner");
    expect(en.reasonChecksTimeout("- x", 2)).toContain("sandpipe runner setup");
  });
});

describe("外部额度文案（#392）", () => {
  it("reasonChecksQuota 中文写明外部额度、不是代码失败、检查额度的下一步，带上检查列表", () => {
    const m = messages("zh");
    const body = m.reasonChecksQuota("- build：account payments have failed");
    expect(body).toContain("外部额度");
    expect(body).toContain("不是代码失败");
    expect(body).toContain("Settings → Billing");
    expect(body).toContain("sandpipe retry");
    expect(body).toContain("- build：account payments have failed");
  });

  it("英文两条都写明 external quota、not a code failure 和下一步", () => {
    const checks = en.reasonChecksQuota("- build: account payments have failed");
    expect(checks).toContain("external quota");
    expect(checks).toContain("not a code failure");
    expect(checks).toContain("Settings → Billing");
    expect(checks).toContain("sandpipe retry");
    expect(checks).toContain("- build: account payments have failed");
  });
});

describe("标签描述长度", () => {
  // GitHub 标签描述最多 100 个字符，超了 gh label create 报 422、标签建不起来（e2e R3：英文 merging 标签）。
  // GitHub label descriptions are capped at 100 characters; longer ones make gh label create fail with 422 (e2e R3: the English merging label).
  it.each(["zh", "en"] as const)("%s 的所有 *LabelDesc 不超过 100 个字符", (lang) => {
    const m = messages(lang) as unknown as Record<string, unknown>;
    const descs = Object.entries(m).filter(([k, v]) => k.endsWith("LabelDesc") && typeof v === "string");
    expect(descs.length).toBeGreaterThan(0);
    for (const [k, v] of descs) expect([...(v as string)].length, k).toBeLessThanOrEqual(100);
  });
});

describe("limitedWaiting（#48）", () => {
  it("中英文正文写明阶段、档案、恢复时间，末尾是标记", () => {
    const mark = "<!-- sandcastle:limited -->";
    for (const lang of ["zh", "en"] as const) {
      const body = messages(lang).limitedWaiting("implement", ["opus", "glm"], "2026/11/26 11:02:00", mark);
      expect(body).toContain("implement");
      expect(body).toContain("`opus`");
      expect(body).toContain("`glm`");
      expect(body).toContain("2026/11/26 11:02:00");
      expect(body.endsWith(mark)).toBe(true);
    }
  });
});

describe("通知原因（#133）", () => {
  it("全部档案撞限额：中英都写明阶段、档案名和恢复时间", () => {
    expect(messages("zh").notifyLimited("implement", ["opus", "glm"], "2026/11/26 11:02:00"))
      .toBe("阶段 implement 的档案（opus、glm）都撞上了用量限额，预计 2026/11/26 11:02:00（本地时间）恢复后接着跑。");
    expect(messages("en").notifyLimited("implement", ["opus", "glm"], "2026/11/26 11:02:00"))
      .toBe("every profile for phase implement (opus, glm) hit its usage limit; the run resumes around 2026/11/26 11:02:00 (local time).");
  });

  it("可疑限额连续 3 次的提醒：中英都带档案名和要检查的环境变量名（#756）", () => {
    expect(messages("zh").notifySuspectedLimit("glm"))
      .toBe("档案 glm 连续 3 次被第三方端点报 unrecognized_model（疑似限额），期间没有成功过；多半是模型名或端点配错了，请检查该档案的 ANTHROPIC_DEFAULT_*_MODEL 和 ANTHROPIC_BASE_URL。");
    expect(messages("en").notifySuspectedLimit("glm"))
      .toBe("profile glm was reported unrecognized_model (a suspected usage limit) by the third-party endpoint 3 times in a row with no success in between; the model name or the endpoint is probably misconfigured — check the profile's ANTHROPIC_DEFAULT_*_MODEL and ANTHROPIC_BASE_URL.");
    for (const lang of ["zh", "en"] as const) {
      const reason = messages(lang).notifySuspectedLimit("glm");
      expect(reason).toContain("glm");
      expect(reason).toContain("ANTHROPIC_DEFAULT_");
    }
  });

  it("prep 撞限额只写恢复时间；prep stuck 让人看议题上的评论", () => {
    expect(messages("zh").notifyPrepLimited("2026/11/26 11:02:00")).toBe("prep 撞上了用量限额，预计 2026/11/26 11:02:00（本地时间）恢复后接着跑。");
    expect(messages("en").notifyPrepLimited("2026/11/26 11:02:00")).toBe("prep hit its usage limit; it resumes around 2026/11/26 11:02:00 (local time).");
    expect(messages("zh").notifyPrepStuck).toBe("prep 要人拍板或缺信息，见议题上的评论。");
    expect(messages("en").notifyPrepStuck).toBe("prep needs a human decision or more information; see the comments on the ticket.");
  });

  it("prep stuck 的「需要你做」段：中英都含 prep 留下的问题原文和去掉 stuck 的办法（#671）", () => {
    expect(messages("zh").notifyPrepStuckAction("要拍板：选 A 还是 B？", "sandcastle:stuck"))
      .toBe("要拍板：选 A 还是 B？\n\n在议题上评论回答，然后去掉 `sandcastle:stuck`。");
    const en = messages("en").notifyPrepStuckAction("Decide: A or B?", "sandcastle:stuck");
    expect(en).toContain("Decide: A or B?");
    expect(en).toContain("`sandcastle:stuck`");
    expect(en).toContain("Answer in a comment on the ticket");
  });

  it("doctor --notify-test / notify --test 发的测试消息：中英各一句（#134、#1044）", () => {
    expect(messages("zh").notifyTest).toBe("这是 sandpipe 发的测试消息（doctor --notify-test / notify --test）。");
    expect(messages("en").notifyTest).toBe("this is a test message from sandpipe (doctor --notify-test / notify --test).");
  });
});

describe("gateEnvDown（#54）", () => {
  it("中英文都写明匹配到的那一行，并提示去掉 stuck", () => {
    const line = "connect ECONNREFUSED 127.0.0.1:5432";
    expect(messages("zh").gateEnvDown(line, "`sandcastle:stuck`")).toBe("门槛依赖的服务连不上（`connect ECONNREFUSED 127.0.0.1:5432`），重试用完仍未恢复。先把服务起来，再去掉 `sandcastle:stuck`。");
    const en = messages("en").gateEnvDown(line, "`sandcastle:stuck`");
    expect(en).toContain("`connect ECONNREFUSED 127.0.0.1:5432`");
    expect(en).toContain("`sandcastle:stuck`");
  });
});

describe("worktreeRace（#1221）", () => {
  it("中英文首行都写明 worktree 竞态与已重试 3 次，报错行原样带出，并提示去掉 stuck", () => {
    const line = "Error: statfs /repo/.git/worktrees/sandcastle-issue-3055/config.worktree: no such file or directory";
    const zh = messages("zh").worktreeRace(line, "`sandcastle:stuck`");
    expect(zh.startsWith("沙箱创建时其他 worktree 被删除（竞态），已重试 3 次：Error: statfs")).toBe(true);
    expect(zh).toContain("`sandcastle:stuck`");
    const en = messages("en").worktreeRace(line, "`sandcastle:stuck`");
    expect(en.startsWith("sandbox creation raced with another worktree being removed; retried 3 times: Error: statfs")).toBe(true);
    expect(en).toContain("`sandcastle:stuck`");
  });
});

describe("resourceLimit（S09c-1，#289）", () => {
  it("中文写明超限那一行、不进 fix、证据位置，并提示调大限额后去掉 stuck", () => {
    const zh = messages("zh").resourceLimit("[sandpipe] 资源超限：内存超过上限 512 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）", "`sandcastle:stuck`");
    expect(zh).toContain("内存超过上限 512 MiB");
    expect(zh).toContain("按卡住处理（资源超限，不进 fix）");
    expect(zh).toContain("`.sandcastle/logs/events.jsonl`");
    expect(zh).toContain("`.sandcastle/logs/errors.log`");
    expect(zh).toContain("调大 `.sandcastle/sandcastle.config.ts` 里 `runPolicy.resources`");
    expect(zh).toContain("去掉 `sandcastle:stuck`");
  });

  it("英文写明超限那一行、不进 fix、证据位置，并提示调大限额后去掉 stuck", () => {
    const en = messages("en").resourceLimit("[sandpipe] resource limit hit: memory exceeded its 512 MiB limit and a process was OOM-killed (runPolicy.resources.memoryMb)", "`sandcastle:stuck`");
    expect(en).toContain("memory exceeded its 512 MiB limit");
    expect(en).toContain("treated as stuck (resource limit; no fix session)");
    expect(en).toContain("`.sandcastle/logs/events.jsonl`");
    expect(en).toContain("`.sandcastle/logs/errors.log`");
    expect(en).toContain("`runPolicy.resources`");
    expect(en).toContain("remove `sandcastle:stuck`");
  });
});

describe("authExhausted（#142 打回后的上限）", () => {
  it("中英文都写明 3 次、凭据未更换，并提示换凭据后去掉 stuck", () => {
    const zh = messages("zh").authExhausted("invalid API key", "`sandcastle:stuck`");
    expect(zh).toContain("连续 3 次撞上认证失效、凭据一直没换（`invalid API key`）");
    expect(zh).toContain("去掉 `sandcastle:stuck`");
    const en = messages("en").authExhausted("invalid API key", "`sandcastle:stuck`");
    expect(en).toContain("3 times in a row");
    expect(en).toContain("`invalid API key`");
    expect(en).toContain("`sandcastle:stuck`");
  });
});

describe("ticketBudget（#151 单个议题花费上限）", () => {
  it("中文写明已用、上限，并提示先调大上限再去掉 stuck", () => {
    const zh = messages("zh").ticketBudget("250.0k", "200.0k", "`sandcastle:stuck`");
    expect(zh).toContain("已经用掉 250.0k 个 token");
    expect(zh).toContain("上限 200.0k");
    expect(zh).toContain("调大 `spendLimit.ticketTokens` 再去掉 `sandcastle:stuck`");
    expect(zh).toContain("下一个会话会马上再次停下");
  });

  it("英文写明已用、上限，并提示先调大上限再去掉 stuck", () => {
    const en = messages("en").ticketBudget("250.0k", "200.0k", "`sandcastle:stuck`");
    expect(en).toContain("already spent 250.0k tokens");
    expect(en).toContain("cap of 200.0k");
    expect(en).toContain("Raise `spendLimit.ticketTokens`");
    expect(en).toContain("before removing `sandcastle:stuck`");
    expect(en).toContain("stops again right away");
  });
});

describe("main-broken 挡合并文案带分支（#619）", () => {
  it("给 branch 时 reasonMainBroken / mainFixedRebase 说「集成分支」，中英都写分支名", () => {
    expect(messages("zh").reasonMainBroken(31, "acc/br-c")).toBe("集成分支 `acc/br-c` 上的兜底完整测试失败，等 #31 修好后再合并。");
    expect(messages("en").reasonMainBroken(31, "acc/br-c")).toBe("The fallback full test run on integration branch `acc/br-c` failed; waiting for #31 to be fixed before merging.");
    expect(messages("zh").mainFixedRebase("acc/br-c")).toBe("集成分支 `acc/br-c` 的兜底完整测试已修好，rebase 到最新的 acc/br-c 后重跑门槛再合并");
    expect(messages("en").mainFixedRebase("acc/br-c")).toBe("The fallback full test on integration branch `acc/br-c` is fixed; rebasing onto the latest acc/br-c and rerunning the gate before merging");
  });

  it("不给 branch 时与现状逐字相同（目标是 baseBranch）", () => {
    expect(messages("zh").reasonMainBroken(31)).toBe("main 上的兜底完整测试失败，等 #31 修好后再合并。");
    expect(messages("en").reasonMainBroken(31)).toBe("The fallback full test run on main failed; waiting for #31 to be fixed before merging.");
    expect(messages("zh").mainFixedRebase()).toBe("main 兜底测试已修好，rebase 到最新 main 后重跑门槛再合并");
    expect(messages("en").mainFixedRebase()).toBe("The fallback full test on main is fixed; rebasing onto the latest main and rerunning the gate before merging");
  });
});
