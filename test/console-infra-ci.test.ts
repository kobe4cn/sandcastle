// 控制台「运行环境」页 CI 块（#1125，#1115 第二片）的服务端判断：summarizeChecks 把 gh pr checks 的 state /
// bucket 归类成排队 / 运行中 / 失败 / 通过四格（QUEUED / PENDING / WAITING / REQUESTED 算排队、IN_PROGRESS 算
// 运行中、其余按 bucket，fail / cancel 算失败、pass / skipping 算通过），最早一个排队中检查的等待秒数与超过
// 10 分钟的 warn（startedAt 缺失或零值按等待未知、不标黄），认不出的状态让整条 PR unknown（绝不默认算通过），
// 非 JSON / 不是数组 / 形状不对也失败；collectCi 按 forge 分平台——GitHub 只看分支前缀 sandcastle/ 且非跨仓库
// 的开着的 PR（每条单独查 checks，调用失败或状态认不出只让那条 PR unknown）、pr list 失败 / 非 JSON / 形状
// 不对整块 unknown；GitLab 的 Runner 用 #1124 的 parseRunners（不带 type=project_type，群组 / 共享 Runner 也算）
// 加一次 tag_list=sandpipe 查询按 id 集合标 sandpipe（id 为 null 记 false；tag 查询失败整半块 unknown，不能
// 默认 false）、排队 job 只数条数满 100 标 atLeast、runners / pending 两半各自 fail-closed；checks: "none"
// 直接 off（一个命令都不调）、forge 读不到或认不出 unknown；execRun 默认查询带 cwd 与超时、gh 退出码 8 时
// stdout 照成功；ciCache 的 60 秒窗口与 refresh 跳过；matchApiRoute 认 /api/infra/ci、其余 /api/infra/* 不认；
// 英文文案单独断言。
// The infra page's CI block judgment (#1125, the second slice of #1115), server side: summarizeChecks sorts gh
// pr checks's state / bucket into the queued / running / failed / passed counts (QUEUED / PENDING / WAITING /
// REQUESTED count queued, IN_PROGRESS running, the rest by bucket — fail / cancel failed, pass / skipping
// passed), the seconds the oldest queued check has waited and the past-10-minutes warn (a missing or zero
// startedAt reads as wait unknown, no flag), an unrecognized state makes the whole PR unknown (never defaulting
// to a pass), and non-JSON / non-array / wrong shapes fail; collectCi splits by forge — GitHub only looks at open
// PRs with the sandcastle/ branch prefix that aren't cross-repository (one checks call each; a failed call or
// unrecognized states mark just that PR unknown), while a failed pr list, non-JSON or a wrong shape makes the
// whole block unknown; GitLab's runners ride #1124's parseRunners (no type=project_type — group and shared
// runners count) plus a tag_list=sandpipe query marking sandpipe by the id set (a null id records false; a
// failed tag query makes the half unknown, never defaulting to false), pending jobs count rows only with atLeast
// on a full 100, and the runners / pending halves fail closed independently; checks: "none" answers off straight
// away (no command runs), an unreadable or unrecognized forge answers unknown; execRun's default runner carries
// cwd and a timeout, gh's exit 8 reading as success with the stdout; ciCache's 60-second window and the refresh
// skip; matchApiRoute takes /api/infra/ci and nothing else under /api/infra/*; English copy gets its own case.
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchApiRoute } from "../src/console/actions.ts";
import { ciCache, collectCi, execRun, summarizeChecks, type CiRun, type InfraCi, type PrCiRow } from "../src/console/infra-ci.ts";
import { setTermLanguage } from "../src/term.ts";

afterEach(() => {
  setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
});

const NOW = 1_767_000_000_000;
/** now 往前 sec 秒的 ISO 时刻（gh 的 startedAt 形状）。 / An ISO instant sec seconds before now (gh's startedAt shape). */
const ago = (sec: number): string => new Date(NOW - sec * 1000).toISOString();

/** 一条 gh pr checks 的检查行（真实输出形状：name、state、bucket、startedAt）。 / One gh pr checks row (the real output shape: name, state, bucket, startedAt). */
const check = (state: string, bucket: string, startedAt?: string): unknown => ({ name: "gate", state, bucket, ...(startedAt === undefined ? {} : { startedAt }) });

/** gh pr list 的一行（真实输出形状：number、headRefName、isCrossRepository；#1305 起清单带 additions / deletions，桩里可选）。 / One gh pr list row (the real output shape: number, headRefName, isCrossRepository; since #1305 the listing also asks for additions / deletions, optional here). */
const prListRow = (number: number, headRefName: string, isCrossRepository: boolean, additions?: number | string, deletions?: number | string): unknown => ({
  number,
  headRefName,
  isCrossRepository,
  ...(additions === undefined ? {} : { additions }),
  ...(deletions === undefined ? {} : { deletions }),
});

/** 桩 run：按「cmd + 参数串」查表回答；没登记的调用回失败，calls 记下全部调用便于断言没多调。 / A stub run: answers from a table keyed "cmd + args"; unlisted calls fail, calls records everything so tests can assert nothing extra ran. */
const stubRun = (map: Record<string, string | { ok: boolean; out: string }>): CiRun & { calls: string[][] } => {
  const calls: string[][] = [];
  const run = (cmd: string, args: string[]): ReturnType<CiRun> => {
    calls.push([cmd, ...args]);
    const v = map[`${cmd} ${args.join(" ")}`];
    if (v === undefined) return { ok: false as const, out: "stub: unexpected call" };
    return typeof v === "string" ? { ok: true as const, out: v } : { ...v };
  };
  return Object.assign(run, { calls });
};

describe("summarizeChecks（#1125）", () => {
  it("四种状态归类：QUEUED / PENDING / WAITING / REQUESTED 算排队、IN_PROGRESS 算运行中，fail / cancel 与 pass / skipping 按 bucket 归类", () => {
    const json = JSON.stringify([check("QUEUED", "pending", ago(30)), check("PENDING", "pending", ago(20)), check("WAITING", "pending", ago(15)), check("REQUESTED", "pending", ago(10)), check("IN_PROGRESS", "pending"), check("FAILURE", "fail"), check("CANCELLED", "cancel"), check("SUCCESS", "pass"), check("SKIPPING", "skipping")]);
    expect(summarizeChecks(json, NOW)).toEqual({ ok: true, queued: 4, running: 1, failed: 2, passed: 2, oldestQueuedSec: 30, warn: false });
  });

  it("最早一个排队中检查的等待秒数取最大的等待，超过 10 分钟带 warn、恰好 600 秒不带", () => {
    const json = JSON.stringify([check("QUEUED", "pending", ago(601)), check("QUEUED", "pending", ago(90)), check("SUCCESS", "pass")]);
    expect(summarizeChecks(json, NOW)).toEqual({ ok: true, queued: 2, running: 0, failed: 0, passed: 1, oldestQueuedSec: 601, warn: true });
    expect(summarizeChecks(JSON.stringify([check("QUEUED", "pending", ago(600))]), NOW)).toEqual({
      ok: true,
      queued: 1,
      running: 0,
      failed: 0,
      passed: 0,
      oldestQueuedSec: 600,
      warn: false,
    });
  });

  it("排队检查的 startedAt 缺失或零值（0001-01-01T00:00:00Z）→ 等待未知（oldestQueuedSec null、不标黄）；一个有、一个没有也算未知", () => {
    const zero = "0001-01-01T00:00:00Z";
    for (const row of [check("QUEUED", "pending"), check("QUEUED", "pending", zero)]) {
      expect(summarizeChecks(JSON.stringify([row]), NOW)).toEqual({ ok: true, queued: 1, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false });
    }
    expect(summarizeChecks(JSON.stringify([check("QUEUED", "pending", ago(50)), check("QUEUED", "pending")]), NOW)).toEqual({
      ok: true,
      queued: 2,
      running: 0,
      failed: 0,
      passed: 0,
      oldestQueuedSec: null,
      warn: false,
    });
  });

  it("没有检查（gh 无检查的空数组）→ 全 0、等待未知；startedAt 在未来（时钟偏斜）等待秒数不出现负数", () => {
    expect(summarizeChecks("[]", NOW)).toEqual({ ok: true, queued: 0, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false });
    expect(summarizeChecks(JSON.stringify([check("QUEUED", "pending", ago(-30))]), NOW)).toEqual({
      ok: true,
      queued: 1,
      running: 0,
      failed: 0,
      passed: 0,
      oldestQueuedSec: 0,
      warn: false,
    });
  });

  it("认不出的 state / bucket 组合 → ok:false 带原因（绝不默认算通过）", () => {
    expect(summarizeChecks(JSON.stringify([check("WHAT_IS_THIS", "pending")]), NOW).ok).toBe(false);
    const badBucket = summarizeChecks(JSON.stringify([check("SUCCESS", "pass"), check("SUCCESS", "some-new-bucket")]), NOW);
    expect(badBucket.ok).toBe(false);
    expect(badBucket.ok ? "" : badBucket.reason).toContain("认不出");
    expect(badBucket.ok ? "" : badBucket.reason).toContain("some-new-bucket");
  });

  it("非 JSON、不是数组、元素不是对象、缺字符串 state → 全部失败（fail-closed）", () => {
    expect(summarizeChecks("not json", NOW).ok).toBe(false);
    expect(summarizeChecks(JSON.stringify({ bucket: "pass" }), NOW).ok).toBe(false);
    expect(summarizeChecks(JSON.stringify(["gate"]), NOW).ok).toBe(false);
    expect(summarizeChecks(JSON.stringify([{ name: "gate", bucket: "pass" }]), NOW).ok).toBe(false);
  });
});

describe("collectCi GitHub（#1125）", () => {
  const listArgs = "gh pr list --state open --search head:sandcastle/ --json number,headRefName,isCrossRepository,additions,deletions --limit 50";
  const checksArgs = (n: number): string => `gh pr checks ${n} --json name,state,bucket,startedAt`;

  it("只看分支前缀 sandcastle/ 且非跨仓库的开着的 PR，每条单独查检查；桩覆盖 queued / in_progress / failure / success 四种状态", () => {
    const run = stubRun({
      [listArgs]: JSON.stringify([prListRow(1125, "sandcastle/issue-1125", false), prListRow(99, "sandcastle/issue-99", true), prListRow(77, "feature/x", false)]),
      [checksArgs(1125)]: JSON.stringify([check("QUEUED", "pending", ago(30)), check("IN_PROGRESS", "pending"), check("FAILURE", "fail"), check("SUCCESS", "pass")]),
    });
    const out = collectCi({ forge: "github", checks: "all" }, run, NOW);
    expect(out).toEqual({
      kind: "github",
      prs: [{ number: 1125, branch: "sandcastle/issue-1125", queued: 1, running: 1, failed: 1, passed: 1, oldestQueuedSec: 30, warn: false }],
      truncated: false,
    });
    expect(run.calls.map((c) => c.join(" "))).toEqual([listArgs, checksArgs(1125)]);
  });

  it("gh pr list 先在服务端按 head:sandcastle/ 搜索再截断（--search 在 --limit 之前生效），非 sandcastle PR 再多也挤不掉 sandpipe 的 PR", () => {
    const run = stubRun({ [listArgs]: "[]" });
    collectCi({ forge: "github", checks: "all" }, run, NOW);
    const args = run.calls[0];
    expect(args.slice(0, 3)).toEqual(["gh", "pr", "list"]);
    const i = args.indexOf("--search");
    expect(i).toBeGreaterThan(0);
    expect(args[i + 1]).toBe("head:sandcastle/");
  });

  it("gh pr list 回的条数正好等于上限 50 → truncated: true（不是完整数据）；少于 50 → truncated: false", () => {
    const fifty = Array.from({ length: 50 }, (_, k) => prListRow(2000 + k, `sandcastle/issue-${2000 + k}`, true));
    const full = collectCi({ forge: "github", checks: "all" }, stubRun({ [listArgs]: JSON.stringify(fifty) }), NOW);
    expect(full).toEqual({ kind: "github", prs: [], truncated: true });
    const fortyNine = collectCi({ forge: "github", checks: "all" }, stubRun({ [listArgs]: JSON.stringify(fifty.slice(1)) }), NOW);
    expect(fortyNine).toEqual({ kind: "github", prs: [], truncated: false });
  });

  it("排队超过 10 分钟的那条 PR 带 warn", () => {
    const run = stubRun({
      [listArgs]: JSON.stringify([prListRow(1125, "sandcastle/issue-1125", false)]),
      [checksArgs(1125)]: JSON.stringify([check("QUEUED", "pending", ago(700)), check("SUCCESS", "pass")]),
    });
    const out = collectCi({ forge: "github", checks: "all" }, run, NOW) as { kind: "github"; prs: PrCiRow[] };
    expect(out.prs[0]).toMatchObject({ number: 1125, oldestQueuedSec: 700, warn: true });
  });

  it("pr list 失败、非 JSON、不是数组或元素缺字段 → 整块 unknown 带脱敏原因（绝不装成没有 PR）", () => {
    const failed = collectCi({ forge: "github", checks: "all" }, stubRun({ [listArgs]: { ok: false, out: "gh: some error" } }), NOW);
    expect(failed.kind).toBe("unknown");
    expect(failed.kind === "unknown" && failed.reason).toContain("查开着的 PR 失败");
    for (const [name, body] of [["非 JSON", "not json"], ["不是数组", JSON.stringify({ ok: true })], ["缺 number", JSON.stringify([{ headRefName: "sandcastle/x", isCrossRepository: false }])], ["缺 headRefName", JSON.stringify([{ number: 1, isCrossRepository: false }])], ["缺 isCrossRepository", JSON.stringify([{ number: 1, headRefName: "sandcastle/x" }])]] as const) {
      const out = collectCi({ forge: "github", checks: "all" }, stubRun({ [listArgs]: body }), NOW);
      expect(out.kind, name).toBe("unknown");
    }
  });

  it("单条 PR 的 checks 调用失败（无检查除外）→ 只有那条 PR unknown、branch 保留，其余照常", () => {
    const run = stubRun({
      [listArgs]: JSON.stringify([prListRow(1125, "sandcastle/issue-1125", false), prListRow(1126, "sandcastle/issue-1126", false)]),
      [checksArgs(1125)]: { ok: false, out: "gh: network down" },
      [checksArgs(1126)]: JSON.stringify([check("SUCCESS", "pass")]),
    });
    const out = collectCi({ forge: "github", checks: "all" }, run, NOW) as { kind: "github"; prs: PrCiRow[] };
    expect(out.prs[0]).toEqual({ number: 1125, branch: "sandcastle/issue-1125", unknown: { reason: expect.stringContaining("查 PR #1125 的检查失败") } });
    expect(out.prs[1]).toMatchObject({ number: 1126, passed: 1 });
  });

  it("gh 报 no checks reported（stderr，非零退出）→ 这条 PR 是合法的 0 项", () => {
    const run = stubRun({
      [listArgs]: JSON.stringify([prListRow(1125, "sandcastle/issue-1125", false)]),
      [checksArgs(1125)]: { ok: false, out: "no checks reported on the 'sandcastle/issue-1125' branch" },
    });
    expect(collectCi({ forge: "github", checks: "all" }, run, NOW)).toEqual({
      kind: "github",
      prs: [{ number: 1125, branch: "sandcastle/issue-1125", queued: 0, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false }],
      truncated: false,
    });
  });

  it("检查状态认不出 → 只有那条 PR unknown（原因含认不出的值）", () => {
    const run = stubRun({
      [listArgs]: JSON.stringify([prListRow(1125, "sandcastle/issue-1125", false)]),
      [checksArgs(1125)]: JSON.stringify([check("SUCCESS", "pass"), check("WHATEVER", "pending")]),
    });
    const out = collectCi({ forge: "github", checks: "all" }, run, NOW) as { kind: "github"; prs: PrCiRow[] };
    expect(out.prs[0]).toEqual({ number: 1125, branch: "sandcastle/issue-1125", unknown: { reason: expect.stringContaining("认不出") } });
  });

  it("分支名剥控制字符（\u000B 等）与双向控制符再进结果（ADR 0020）", () => {
    const run = stubRun({
      [listArgs]: JSON.stringify([prListRow(1125, "sandcastle/issue-\u000B1125‎x", false)]),
      [checksArgs(1125)]: { ok: false, out: "no checks reported on the branch" },
    });
    const out = collectCi({ forge: "github", checks: "all" }, run, NOW) as { kind: "github"; prs: PrCiRow[] };
    expect(out.prs[0]).toEqual({
      number: 1125,
      branch: "sandcastle/issue-1125x",
      queued: 0,
      running: 0,
      failed: 0,
      passed: 0,
      oldestQueuedSec: null,
      warn: false,
    });
  });

  it("pr list 的 additions / deletions（#1305）：非负整数照抄到行上（checks 失败的 unknown 行也带）；缺失、负数、小数、字符串不带，其余字段照常、不整块 unknown", () => {
    const none = { ok: false as const, out: "no checks reported on the branch" };
    const run = stubRun({
      [listArgs]: JSON.stringify([
        prListRow(1125, "sandcastle/issue-1125", false, 120, 45),
        prListRow(1126, "sandcastle/issue-1126", false, 0, 0),
        prListRow(1127, "sandcastle/issue-1127", false, -1, 3),
        prListRow(1128, "sandcastle/issue-1128", false, 1.5, 0),
        prListRow(1129, "sandcastle/issue-1129", false, "12", 0),
        prListRow(1130, "sandcastle/issue-1130", false),
      ]),
      [checksArgs(1125)]: JSON.stringify([check("FAILURE", "fail"), check("SUCCESS", "pass")]),
      [checksArgs(1126)]: { ok: false, out: "gh: network down" },
      [checksArgs(1127)]: none,
      [checksArgs(1128)]: none,
      [checksArgs(1129)]: none,
      [checksArgs(1130)]: none,
    });
    const out = collectCi({ forge: "github", checks: "all" }, run, NOW) as { kind: "github"; prs: PrCiRow[] };
    expect(out.kind).toBe("github");
    expect(out.prs[0]).toEqual({ number: 1125, branch: "sandcastle/issue-1125", queued: 0, running: 0, failed: 1, passed: 1, oldestQueuedSec: null, warn: false, additions: 120, deletions: 45 });
    // 行数来自 pr list，与 checks 无关：查不到检查的那条走 unknown，行数照带。 / The counts come from pr list,
    // independent of checks: the checks-failed row goes unknown and still carries them.
    expect(out.prs[1]).toEqual({ number: 1126, branch: "sandcastle/issue-1126", unknown: { reason: expect.stringContaining("查 PR #1126 的检查失败") }, additions: 0, deletions: 0 });
    // 缺失 / 负数 / 小数 / 字符串的行数不算数：行上不带这两个字段，其余照常（单条不 unknown、整块不废）。 / Missing /
    // negative / decimal / string counts don't count: the fields drop off the row, everything else stays (no
    // per-PR unknown, no dead block).
    for (const i of [2, 3, 4, 5]) {
      expect(out.prs[i]).toEqual({ number: 1125 + i, branch: `sandcastle/issue-${1125 + i}`, queued: 0, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false });
    }
  });
});

describe("collectCi GitLab（#1125）", () => {
  // #1252 起两次 Runner 查询都带 per_page=100&page=1（翻页读完，短页即停，桩只出一页）
  // Since #1252 both runner queries carry per_page=100&page=1 (read to the end, a short page stops; the stub answers one page).
  const runnersArgs = "glab api projects/:id/runners?per_page=100&page=1";
  const tagArgs = "glab api projects/:id/runners?tag_list=sandpipe&per_page=100&page=1";
  const jobsArgs = "glab api projects/:id/jobs?scope[]=pending&per_page=100";

  it("Runner 判定用 parseRunners（不带 type=project_type，群组 / 共享 Runner 也算），sandpipe 标记按 tag 查询的 id 集合，id 为 null 记 false；排队 job 数条数", () => {
    const run = stubRun({
      [runnersArgs]: JSON.stringify([{ id: 9, status: "online", runner_type: "project_type" }, { status: "offline" }]),
      [tagArgs]: JSON.stringify([{ id: 9 }]),
      [jobsArgs]: JSON.stringify([{ id: 1 }, { id: 2 }]),
    });
    const out = collectCi({ forge: "gitlab", checks: "required" }, run, NOW);
    expect(out).toEqual({
      kind: "gitlab",
      runners: {
        ok: true,
        runners: [
          { id: 9, type: "project", online: true, paused: false, available: true, sandpipe: true },
          { id: null, type: "unknown", online: false, paused: false, available: false, sandpipe: false },
        ],
      },
      pending: { ok: true, jobs: 2, atLeast: false },
    });
    expect(run.calls.map((c) => c.join(" "))).toEqual([runnersArgs, tagArgs, jobsArgs]);
  });

  it("Runner 与 tag 查询都翻页读完：120 台分两页（含 tag_list=sandpipe 那次），第二页的 sandpipe 标记也照实标（#1252）", () => {
    const page = (n: number, startId: number): string => JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: startId + i, status: "online", runner_type: "project_type" })));
    const run = stubRun({
      [runnersArgs]: page(100, 0),
      "glab api projects/:id/runners?per_page=100&page=2": page(20, 100),
      [tagArgs]: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i }))),
      "glab api projects/:id/runners?tag_list=sandpipe&per_page=100&page=2": JSON.stringify([{ id: 119 }]),
      [jobsArgs]: JSON.stringify([]),
    });
    const out = collectCi({ forge: "gitlab", checks: "required" }, run, NOW) as { kind: "gitlab"; runners: { ok: true; runners: { id: number | null; sandpipe: boolean }[] } };
    expect(out.runners.ok).toBe(true);
    expect(out.runners.runners).toHaveLength(120);
    // 只有第 119 台带 sandpipe 标签，第一页与第二页其余都记 false
    // only runner 119 carries the sandpipe tag, everyone else on either page records false
    expect(out.runners.runners.filter((r) => r.sandpipe)).toEqual([expect.objectContaining({ id: 119, sandpipe: true })]);
    expect(run.calls.filter((c) => c.join(" ").includes("page=2"))).toHaveLength(2);
  });

  it("排队 job 满 100 条 → atLeast: true（页面写「至少 100」）", () => {
    const run = stubRun({
      [runnersArgs]: JSON.stringify([]),
      [tagArgs]: JSON.stringify([]),
      [jobsArgs]: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i }))),
    });
    const out = collectCi({ forge: "gitlab", checks: "required" }, run, NOW) as { kind: "gitlab"; pending: { ok: true; jobs: number; atLeast: boolean } };
    expect(out.pending).toEqual({ ok: true, jobs: 100, atLeast: true });
  });

  it("runners / pending 各自 fail-closed：Runner 查询或解析失败、tag 查询失败（不能默认 false）、排队 job 失败都只废自己那半块", () => {
    // runners 查询失败：runners unknown、pending 照常。 / A failed runners query: runners unknown, pending fine.
    const run1 = stubRun({ [runnersArgs]: { ok: false, out: "glab: denied" }, [jobsArgs]: JSON.stringify([{ id: 1 }]) });
    const out1 = collectCi({ forge: "gitlab", checks: "required" }, run1, NOW) as { kind: "gitlab"; runners: { ok: false; reason: string }; pending: { ok: true; jobs: number } };
    expect(out1.runners.ok).toBe(false);
    expect(out1.runners.reason).toContain("查项目可用的 Runner 失败");
    expect(out1.pending).toEqual({ ok: true, jobs: 1, atLeast: false });
    // tag 查询失败：整半块 runners unknown，绝不默认 false。 / A failed tag query: the whole runners half goes
    // unknown, never defaulting to false.
    const run2 = stubRun({ [runnersArgs]: JSON.stringify([{ id: 9, status: "online" }]), [tagArgs]: { ok: false, out: "glab: boom" }, [jobsArgs]: JSON.stringify([]) });
    const out2 = collectCi({ forge: "gitlab", checks: "required" }, run2, NOW) as { kind: "gitlab"; runners: { ok: false; reason: string } };
    expect(out2.runners.ok).toBe(false);
    expect(out2.runners.reason).toContain("sandpipe");
    // runners 返回形状不对（parseRunners fail-closed）。 / A wrong runners shape (parseRunners fails closed).
    const run3 = stubRun({ [runnersArgs]: JSON.stringify([{ status: 3 }]), [tagArgs]: JSON.stringify([{ id: 9 }]), [jobsArgs]: JSON.stringify([]) });
    const out3 = collectCi({ forge: "gitlab", checks: "required" }, run3, NOW) as { kind: "gitlab"; runners: { ok: false; reason: string } };
    expect(out3.runners.ok).toBe(false);
    // pending 失败 / 不是数组：pending unknown、runners 照常。 / A failed or non-array pending: pending unknown,
    // runners fine.
    const run4 = stubRun({ [runnersArgs]: JSON.stringify([{ id: 9, status: "online" }]), [tagArgs]: JSON.stringify([{ id: 9 }]), [jobsArgs]: { ok: false, out: "glab: down" } });
    const out4 = collectCi({ forge: "gitlab", checks: "required" }, run4, NOW) as { kind: "gitlab"; pending: { ok: false; reason: string } };
    expect(out4.pending.ok).toBe(false);
    const run5 = stubRun({ [runnersArgs]: JSON.stringify([{ id: 9, status: "online" }]), [tagArgs]: JSON.stringify([{ id: 9 }]), [jobsArgs]: JSON.stringify({ message: "nope" }) });
    const out5 = collectCi({ forge: "gitlab", checks: "required" }, run5, NOW) as { kind: "gitlab"; pending: { ok: false } };
    expect(out5.pending.ok).toBe(false);
    // tag 返回不是 JSON / 不是数组 / 元素不是对象：runners unknown。 / A non-JSON, non-array or non-object
    // tag return: runners unknown.
    for (const body of ["not json", JSON.stringify({ ids: [] }), JSON.stringify([1])]) {
      const run6 = stubRun({ [runnersArgs]: JSON.stringify([{ id: 9, status: "online" }]), [tagArgs]: body, [jobsArgs]: JSON.stringify([]) });
      const out6 = collectCi({ forge: "gitlab", checks: "required" }, run6, NOW) as { kind: "gitlab"; runners: { ok: false } };
      expect(out6.runners.ok, body).toBe(false);
    }
  });

  it("返回里没有 description、token（parseRunners 只透出 id / type / online / paused / available，加 sandpipe）", () => {
    const run = stubRun({
      [runnersArgs]: JSON.stringify([{ id: 9, status: "online", runner_type: "group_type", description: "desktop", token: "glrt-secret" }]),
      [tagArgs]: JSON.stringify([{ id: 9 }]),
      [jobsArgs]: JSON.stringify([]),
    });
    const out = collectCi({ forge: "gitlab", checks: "required" }, run, NOW) as { kind: "gitlab"; runners: { ok: true; runners: Record<string, unknown>[] } };
    expect(out.runners.runners[0]).toEqual({ id: 9, type: "group", online: true, paused: false, available: true, sandpipe: true });
  });
});

describe("collectCi 的 off 与 unknown（#1125）", () => {
  it("checks: \"none\" 直接 off，一个命令都不调", () => {
    const run = stubRun({});
    expect(collectCi({ forge: "github", checks: "none" }, run, NOW)).toEqual({ kind: "off" });
    expect(collectCi({ checks: "none" }, run, NOW)).toEqual({ kind: "off" });
    expect(run.calls).toEqual([]);
  });

  it("forge 读不到（没传 ci）或认不出 → unknown 带原因", () => {
    const run = stubRun({});
    const missing = collectCi({}, run, NOW);
    expect(missing.kind).toBe("unknown");
    expect(missing.kind === "unknown" && missing.reason).toContain("项目配置读不到");
    const other = collectCi({ forge: "azure-devops", checks: "all" }, run, NOW);
    expect(other.kind).toBe("unknown");
    expect(other.kind === "unknown" && other.reason).toContain("azure-devops");
    expect(run.calls).toEqual([]);
  });
});

describe("execRun（默认查询，#1125）", () => {
  const root = (): string => {
    const d = mkdtempSync(join(tmpdir(), "sandpipe-infra-ci-"));
    return d;
  };

  it("cwd 是仓库根（gh / glab 站在仓库里才认得出项目）", () => {
    const d = root();
    const out = execRun(d)("sh", ["-c", "pwd"]);
    expect(out).toEqual({ ok: true, out: realpathSync(d) });
    rmSync(d, { recursive: true, force: true });
  });

  /** 在临时目录里放假的 gh / glab（按给定退出码退出、stdout 打 JSON），PATH 指过去再调 execRun。 / Drops fake gh / glab into a temp dir (exiting with the given code, JSON on stdout), points PATH at it, then calls execRun. */
  const withFakeBin = <T>(fn: (dir: string) => T): T => {
    const bin = mkdtempSync(join(tmpdir(), "sandpipe-infra-ci-bin-"));
    for (const name of ["gh", "glab"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\nprintf '[{"id":1}]'\nexit "$FAKE_EXIT"\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      return fn(bin);
    } finally {
      process.env.PATH = oldPath;
      delete process.env.FAKE_EXIT;
      rmSync(bin, { recursive: true, force: true });
    }
  };

  it("只有 gh 退出码 8（有检查在跑）且 stdout 有 JSON 才照成功算（github.ts 同款口径）", () => {
    withFakeBin(() => {
      process.env.FAKE_EXIT = "8";
      expect(execRun(root())("gh", ["pr", "checks", "1"])).toEqual({ ok: true, out: '[{"id":1}]' });
    });
  });

  it("gh 退出码 1、stdout 有 JSON → ok:false（不 fail-open），那条 PR / 整块显示 unknown", () => {
    withFakeBin(() => {
      process.env.FAKE_EXIT = "1";
      expect(execRun(root())("gh", ["pr", "checks", "1"]).ok).toBe(false);
      // 接进 collectCi：pr list 以 1 退出 → 整块 unknown。 / Wired into collectCi: pr list exiting 1 → the whole block unknown.
      expect(collectCi({ forge: "github", checks: "all" }, execRun(root()), NOW).kind).toBe("unknown");
    });
  });

  it("glab 任何非零退出（哪怕 8、stdout 有内容）→ ok:false，对应的半块 unknown", () => {
    withFakeBin(() => {
      for (const code of ["1", "8"]) {
        process.env.FAKE_EXIT = code;
        expect(execRun(root())("glab", ["api", "projects/:id/runners"]).ok, code).toBe(false);
        const out = collectCi({ forge: "gitlab", checks: "all" }, execRun(root()), NOW);
        expect(out.kind === "gitlab" && out.runners.ok, code).toBe(false);
        expect(out.kind === "gitlab" && out.pending.ok, code).toBe(false);
      }
    });
  });

  it("非 gh 命令退出码 8 也不放行", () => {
    expect(execRun(root())("sh", ["-c", `printf '{"a":1}'; exit 8`]).ok).toBe(false);
  });

  it("真的失败（stderr、无 stdout）→ ok:false 带原因", () => {
    const out = execRun(root())("sh", ["-c", "printf 'boom' >&2; exit 1"]);
    expect(out).toEqual({ ok: false, out: "boom" });
    expect(execRun(root())("sh", ["-c", "exit 3"]).ok).toBe(false);
  });

  it("超时（20 秒上限制短）按失败算，不挂着等", () => {
    const out = execRun(root(), 200)("sh", ["-c", "sleep 5"]);
    expect(out.ok).toBe(false);
    expect(out.out).not.toBe("");
  });
});

describe("ciCache（#1125）", () => {
  it("60 秒内回同一份，到期重算；refresh 跳过缓存（?refresh=1），重新 put 后新值生效", () => {
    const cache = ciCache();
    const a: InfraCi = { kind: "off" };
    const b: InfraCi = { kind: "github", prs: [], truncated: false };
    cache.put(a, NOW);
    expect(cache.get(NOW, false)).toBe(a);
    expect(cache.get(NOW + 59_999, false)).toBe(a);
    expect(cache.get(NOW + 60_000, false)).toBeNull();
    expect(cache.get(NOW + 1_000, true)).toBeNull();
    cache.put(b, NOW + 1_000);
    expect(cache.get(NOW + 1_000, false)).toBe(b);
  });

  it("ttl 可以注入（测试拨短钟）", () => {
    const cache = ciCache(1_000);
    const a: InfraCi = { kind: "off" };
    cache.put(a, NOW);
    expect(cache.get(NOW + 999, false)).toBe(a);
    expect(cache.get(NOW + 1_000, false)).toBeNull();
  });
});

describe("matchApiRoute（#1125）", () => {
  it("认 /api/infra/ci → { kind: \"infraCi\" }；/api/infra/ci/1、别的 /api/infra/* 不认", () => {
    expect(matchApiRoute("/api/infra/ci")).toEqual({ kind: "infraCi" });
    expect(matchApiRoute("/api/infra/ci/1")).toBeNull();
    expect(matchApiRoute("/api/infra")).toEqual({ kind: "infra" });
    expect(matchApiRoute("/api/infra/1")).toBeNull();
  });
});

describe("英文文案（#1125）", () => {
  it("unknown / 解析失败的 reason 有英文版", () => {
    setTermLanguage("en", {});
    const bad = summarizeChecks("not json", NOW);
    expect(bad).toEqual({ ok: false, reason: "gh's checks output isn't JSON" });
    const missing = collectCi({}, stubRun({}), NOW);
    expect(missing).toEqual({ kind: "unknown", reason: "the project config is unreadable; the CI status can't be queried" });
    const failed = collectCi({ forge: "github", checks: "all" }, stubRun({ "gh pr list --state open --json number,headRefName,isCrossRepository,additions,deletions --limit 50": { ok: false, out: "gh: some error" } }), NOW);
    expect(failed.kind === "unknown" && failed.reason.startsWith("listing open PRs failed:")).toBe(true);
  });
});
