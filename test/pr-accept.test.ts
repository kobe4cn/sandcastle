// PR 验收的候选筛选与已验记录（#656，ADR 0017）：selectCandidates 逐条测跳过原因（fork / draft / sandcastle/
// 分支 / no-accept / 不可信无标签 / 不可信带标签但打标签的人无权限 / head SHA 已验 / 依赖抛错按挡住）与超限
// （已验 5 次不进候选），便宜过滤在前、被挡的不查权限和评论；parse / read / write 坏 JSON 当空（照
// test/digest.test.ts 的临时 root）；parsePrAcceptMarkers 取全部 SHA 去重；补救标记 pr-accept-remedy@ 只认
// 第一行、去重、不计次也不被计成验收（#744），候选的 remedyTried 来自宿主机补救标记（同一份评论读出，#663
// 决定第 1 条）；recordAccepted 先发评论再写文件；
// gatherPrAcceptance 在 listAllOpenPrs 缺省 / 抛错时返回空；已验次数 = 宿主机标记评论 ∪ 状态文件，文件丢了
// 上限不失效；formatPrAcceptance 的中英终端行。
// Candidate selection and the accepted record for PR acceptance (#656, ADR 0017): selectCandidates is tested per
// skip reason (fork / draft / a sandcastle/ branch / no-accept / untrusted author without the label / an untrusted
// author whose label was applied by someone without permission / an already-accepted head SHA / a throwing
// dependency blocking) and the over-limit case (5 accepted times keeps a PR out of candidates), with the cheap
// filters first so blocked PRs get no permission or comment lookups; parse / read / write treat broken JSON as
// empty (temp roots as in test/digest.test.ts); parsePrAcceptMarkers collects all SHAs deduplicated; the remedy
// marker pr-accept-remedy@ counts only on the first line, deduplicates, and neither charges the count nor gets
// counted as an acceptance (#744), a candidate's remedyTried coming from the host remedy markers (read out of the
// same comments, #663 decision 1); recordAccepted
// posts the comment before writing the file; gatherPrAcceptance returns empty with listAllOpenPrs missing or
// throwing; the accepted count = host marker comments ∪ the state file, so a lost file never disables the cap;
// formatPrAcceptance's terminal lines in both languages.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Author } from "../src/trust.ts";
import type { ForgeOpenPr } from "../src/forge.ts";
import { setTermLanguage } from "../src/term.ts";
import {
  MAX_ACCEPT,
  PR_ACCEPT_FILE,
  PR_ACCEPT_MARK_PREFIX,
  PR_ACCEPT_OVER_LIMIT_MARK,
  PR_ACCEPT_REMEDY_MARK_PREFIX,
  formatPrAcceptance,
  gatherPrAcceptance,
  parsePrAcceptMarkers,
  parsePrAcceptState,
  parseRemedyMarkers,
  prAcceptMarker,
  prAcceptRemedyMarker,
  prClaimKey,
  readPrAcceptState,
  recordAccepted,
  recordVerdict,
  selectCandidates,
  writePrAcceptState,
} from "../src/pr-accept.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  setTermLanguage("zh", {});
});

/** 一个临时 root（对应真实运行里的 process.cwd()）。 / A temp root (process.cwd() in a real run). */
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-pr-accept-"));
  dirs.push(d);
  return d;
};

/** 造一条 open PR 元数据，只覆盖要测的字段。 / One open-PR metadata row, overriding only the fields under test. */
const pr = (id: string, over: Partial<ForgeOpenPr> = {}): ForgeOpenPr => ({
  id,
  branch: "feature/x",
  base: "main",
  fromFork: false,
  author: { login: "alice", bot: false } satisfies Author,
  headSha: `sha-${id}`,
  isDraft: false,
  labels: [],
  body: "",
  closingIssues: [],
  ...over,
});

/** selectCandidates 的依赖：作者 alice 可信，其余按用例覆盖。 / selectCandidates' deps: alice is trusted; cases override the rest. */
const deps = (
  over: Partial<{ isTrusted: (a: Author) => boolean; trustedLabelOk: (id: string) => boolean; verified: (id: string) => string[]; overLimitNoticed: (id: string) => boolean; remedyTried: (id: string, sha: string) => boolean }> = {},
) => ({
  isTrusted: (a: Author) => a.login === "alice",
  trustedLabelOk: () => true,
  verified: () => [],
  overLimitNoticed: () => false,
  remedyTried: () => false,
  labels: { noAccept: "sandcastle:no-accept", trusted: "sandcastle:trusted" },
  ...over,
});

describe("selectCandidates：跳过原因与候选 / selectCandidates: skip reasons and candidates", () => {
  it("可信作者的普通 PR 进候选，带上 base / 正文 / 关联议题（#708：验收会话要用，main 不再查一次列表）", () => {
    const r = selectCandidates([pr("801", { base: "dev", body: "修复了 X，closes #12", closingIssues: ["12"] })], deps());
    expect(r).toEqual({ candidates: [{ id: "801", branch: "feature/x", headSha: "sha-801", base: "dev", body: "修复了 X，closes #12", closingIssues: ["12"], remedyTried: false }], skipped: [], overLimit: [] });
  });

  it("fork 开的跳过，且不查作者权限和已验记录", () => {
    const isTrusted = vi.fn(deps().isTrusted);
    const verified = vi.fn(deps().verified);
    const r = selectCandidates([pr("801", { fromFork: true })], deps({ isTrusted, verified }));
    expect(r.candidates).toEqual([]);
    expect(r.skipped).toEqual([{ id: "801", reason: "fork" }]);
    expect(isTrusted).not.toHaveBeenCalled();
    expect(verified).not.toHaveBeenCalled();
  });

  it("草稿跳过", () => {
    const r = selectCandidates([pr("801", { isDraft: true })], deps());
    expect(r.skipped).toEqual([{ id: "801", reason: "draft" }]);
  });

  it("sandcastle/ 分支跳过（自己的交付里已验过）", () => {
    const r = selectCandidates([pr("801", { branch: "sandcastle/issue-1" })], deps());
    expect(r.skipped).toEqual([{ id: "801", reason: "sandcastleBranch" }]);
  });

  it("带 no-accept 标签跳过", () => {
    const r = selectCandidates([pr("801", { labels: ["sandcastle:no-accept"] })], deps());
    expect(r.skipped).toEqual([{ id: "801", reason: "noAccept" }]);
  });

  it("作者不可信且没有 trusted 标签跳过，不查 timeline（trustedLabelOk 不被调）", () => {
    const trustedLabelOk = vi.fn(deps().trustedLabelOk);
    const r = selectCandidates([pr("801", { author: { login: "eve", bot: false } })], deps({ trustedLabelOk }));
    expect(r.skipped).toEqual([{ id: "801", reason: "untrusted" }]);
    expect(trustedLabelOk).not.toHaveBeenCalled();
  });

  it("作者不可信、带 trusted 但打标签的人无权限跳过", () => {
    const r = selectCandidates([pr("801", { author: { login: "eve", bot: false }, labels: ["sandcastle:trusted"] })], deps({ trustedLabelOk: () => false }));
    expect(r.skipped).toEqual([{ id: "801", reason: "untrustedLabel" }]);
  });

  it("作者不可信但 trusted 标签有效也进候选", () => {
    const r = selectCandidates([pr("801", { author: { login: "eve", bot: false }, labels: ["sandcastle:trusted"] })], deps());
    expect(r.candidates).toEqual([{ id: "801", branch: "feature/x", headSha: "sha-801", base: "main", body: "", closingIssues: [], remedyTried: false }]);
  });

  it("head SHA 已验过跳过", () => {
    const r = selectCandidates([pr("801")], deps({ verified: () => ["sha-801"] }));
    expect(r.skipped).toEqual([{ id: "801", reason: "verified" }]);
  });

  it("已验 5 次（head SHA 不在其中）标为超限，不进候选也不进跳过", () => {
    const shas = ["s1", "s2", "s3", "s4", "s5"];
    const r = selectCandidates([pr("801")], deps({ verified: () => shas }));
    expect(r.candidates).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.overLimit).toEqual([{ id: "801", count: MAX_ACCEPT, noticed: false }]);
  });

  it("超限项的 noticed 跟着 overLimitNoticed 走（#723：true 表示超限评论已发过，不再发）", () => {
    const shas = ["s1", "s2", "s3", "s4", "s5"];
    const noticed = selectCandidates([pr("801")], deps({ verified: () => shas, overLimitNoticed: () => true })).overLimit;
    expect(noticed).toEqual([{ id: "801", count: MAX_ACCEPT, noticed: true }]);
    const notNoticed = selectCandidates([pr("801")], deps({ verified: () => shas, overLimitNoticed: () => false })).overLimit;
    expect(notNoticed).toEqual([{ id: "801", count: MAX_ACCEPT, noticed: false }]);
  });

  it("已验 4 次还没超限，照常进候选", () => {
    const r = selectCandidates([pr("801")], deps({ verified: () => ["s1", "s2", "s3", "s4"] }));
    expect(r.candidates).toEqual([{ id: "801", branch: "feature/x", headSha: "sha-801", base: "main", body: "", closingIssues: [], remedyTried: false }]);
  });

  it("候选的 remedyTried 跟 deps.remedyTried(id, sha) 走（#744：true 表示这个 head SHA 已补救过一次，不再补救）", () => {
    const remedyTried = vi.fn((_id: string, _sha: string) => true);
    const r = selectCandidates([pr("801")], deps({ remedyTried }));
    expect(r.candidates).toEqual([{ id: "801", branch: "feature/x", headSha: "sha-801", base: "main", body: "", closingIssues: [], remedyTried: true }]);
    expect(remedyTried).toHaveBeenCalledWith("801", "sha-801");
  });

  it("isTrusted / trustedLabelOk / verified 抛错都按挡住处理（fail-closed）", () => {
    const boom = () => {
      throw new Error("api down");
    };
    expect(selectCandidates([pr("801")], deps({ isTrusted: boom })).skipped).toEqual([{ id: "801", reason: "lookup" }]);
    expect(selectCandidates([pr("801", { author: { login: "eve", bot: false }, labels: ["sandcastle:trusted"] })], deps({ trustedLabelOk: boom })).skipped).toEqual([{ id: "801", reason: "lookup" }]);
    expect(selectCandidates([pr("801")], deps({ verified: boom })).skipped).toEqual([{ id: "801", reason: "lookup" }]);
  });
});

describe("状态文件：parse / read / write / 状态快照 / The state file: parse / read / write", () => {
  it("parsePrAcceptState：好形状读回，未知字段忽略", () => {
    expect(parsePrAcceptState({ prs: { "801": { shas: ["a", "b"], extra: 1 } }, extra: 2 })).toEqual({ prs: { "801": { shas: ["a", "b"] } } });
  });

  it("parsePrAcceptState：非对象、缺 prs 或 prs 非对象整体当空", () => {
    expect(parsePrAcceptState(null)).toEqual({ prs: {} });
    expect(parsePrAcceptState("x")).toEqual({ prs: {} });
    expect(parsePrAcceptState({})).toEqual({ prs: {} });
    expect(parsePrAcceptState({ prs: [1, 2] })).toEqual({ prs: {} });
  });

  it("parsePrAcceptState：humanMerge 不是字符串数组时只丢这个字段、保留那条结论（#718，ADR 0013）", () => {
    expect(
      parsePrAcceptState({
        prs: {
          "801": {
            shas: [],
            results: [
              { sha: "s1", verdict: "merge", at: "t1", humanMerge: ["go.sum"] },
              { sha: "s2", verdict: "merge", at: "t2", humanMerge: [] },
              { sha: "s3", verdict: "merge", at: "t3", humanMerge: "go.sum" },
              { sha: "s4", verdict: "human", at: "t4", report: "r", humanMerge: ["a", 1] },
              { sha: "s5", verdict: "merge", at: "t5", humanMerge: null },
            ],
          },
        },
      }).prs["801"]?.results,
    ).toEqual([
      { sha: "s1", verdict: "merge", at: "t1", humanMerge: ["go.sum"] },
      { sha: "s2", verdict: "merge", at: "t2", humanMerge: [] },
      { sha: "s3", verdict: "merge", at: "t3" },
      { sha: "s4", verdict: "human", at: "t4", report: "r" },
      { sha: "s5", verdict: "merge", at: "t5" },
    ]);
  });

  it("parsePrAcceptState：results 宽松读——verdict 不在四个值里、sha / at 非字符串、report 非字符串的条目只丢自己，results 非数组当没有（验收标准 2）", () => {
    expect(
      parsePrAcceptState({
        prs: {
          "801": {
            shas: ["s1"],
            results: [
              { sha: "s1", verdict: "merge", at: "t1", report: "好", extra: 1 },
              { sha: "s2", verdict: "weird", at: "t2" },
              { sha: "s3", verdict: "revise" },
              { sha: 4, verdict: "human", at: "t4" },
              { sha: "s5", verdict: "human", at: "t5", report: 5 },
            ],
          },
          "802": { shas: ["x"], results: "bad" },
          "803": { shas: ["y"], results: [] },
        },
      }),
    ).toEqual({
      prs: {
        "801": { shas: ["s1"], results: [{ sha: "s1", verdict: "merge", at: "t1", report: "好" }] },
        "802": { shas: ["x"] },
        "803": { shas: ["y"] },
      },
    });
  });

  it("parsePrAcceptState：单条坏的只丢那一条，其余保留", () => {
    const raw = { prs: { "801": { shas: ["a"] }, "802": { shas: "a" }, "803": { shas: ["a", 1] }, "804": "x", "805": { shas: [] } } };
    expect(parsePrAcceptState(raw)).toEqual({ prs: { "801": { shas: ["a"] }, "805": { shas: [] } } });
  });

  it("readPrAcceptState：文件不在或坏 JSON 当空；写后读回（先建目录）", () => {
    const r = root();
    expect(readPrAcceptState(r)).toEqual({ prs: {} });
    writePrAcceptState(r, { prs: { "801": { shas: ["a", "b"] } } });
    expect(existsSync(join(r, PR_ACCEPT_FILE))).toBe(true);
    expect(readPrAcceptState(r)).toEqual({ prs: { "801": { shas: ["a", "b"] } } });
    // 手写坏 JSON 再读：当空不抛。 / Hand-written broken JSON then read: empty, no throw.
    writeFileSync(join(r, PR_ACCEPT_FILE), "{oops");
    expect(readPrAcceptState(r)).toEqual({ prs: {} });
  });
});

describe("标记评论：生成与解析 / The marker comment: building and parsing", () => {
  it("prAcceptMarker / parsePrAcceptMarkers：取出全部 SHA 去重，非标记评论忽略", () => {
    expect(prAcceptMarker("abc")).toBe("<!-- sandcastle:pr-accept@abc -->");
    const bodies = [prAcceptMarker("s1"), "普通评论", prAcceptMarker("s2"), prAcceptMarker("s1"), `副标题\n${prAcceptMarker("s3")}`];
    expect(parsePrAcceptMarkers(bodies)).toEqual(["s1", "s2"]);
  });

  it("parsePrAcceptMarkers：空列表返回空", () => {
    expect(parsePrAcceptMarkers([])).toEqual([]);
  });

  it("prAcceptRemedyMarker / parseRemedyMarkers：只认评论第一行、去重，非标记评论忽略（#744）", () => {
    expect(prAcceptRemedyMarker("abc")).toBe("<!-- sandcastle:pr-accept-remedy@abc -->");
    const bodies = [prAcceptRemedyMarker("s1"), "普通评论", prAcceptRemedyMarker("s2"), prAcceptRemedyMarker("s1"), `副标题\n${prAcceptRemedyMarker("s3")}`];
    expect(parseRemedyMarkers(bodies)).toEqual(["s1", "s2"]);
    expect(parseRemedyMarkers([])).toEqual([]);
  });

  it("补救标记不以 pr-accept@ 前缀开头、不被 parsePrAcceptMarkers 计成一次验收（#663 决定 1：补救不占次数额度）", () => {
    expect(PR_ACCEPT_REMEDY_MARK_PREFIX.startsWith(PR_ACCEPT_MARK_PREFIX)).toBe(false);
    expect(prAcceptRemedyMarker("s1").startsWith(PR_ACCEPT_MARK_PREFIX)).toBe(false);
    expect(parsePrAcceptMarkers([prAcceptRemedyMarker("s1"), "正文"])).toEqual([]);
  });
});

describe("recordAccepted：先发评论再写文件 / recordAccepted: comment first, file second", () => {
  it("发宿主机标记评论并把 SHA 并进文件", () => {
    const r = root();
    const posted: { id: string; body: string }[] = [];
    recordAccepted({ root: r, commentPr: (id, body) => posted.push({ id, body }) }, "801", "s1");
    expect(posted).toEqual([{ id: "801", body: "<!-- sandcastle:pr-accept@s1 -->" }]);
    expect(readPrAcceptState(r)).toEqual({ prs: { "801": { shas: ["s1"] } } });
  });

  it("已有的 SHA 不重复写，别的 PR 的记录不动", () => {
    const r = root();
    writePrAcceptState(r, { prs: { "801": { shas: ["s1"] }, "802": { shas: ["x"] } } });
    recordAccepted({ root: r, commentPr: () => {} }, "801", "s2");
    expect(readPrAcceptState(r)).toEqual({ prs: { "801": { shas: ["s1", "s2"] }, "802": { shas: ["x"] } } });
  });

  it("发评论失败往外抛、不写文件（评论是次数的依据）", () => {
    const r = root();
    expect(() => recordAccepted({ root: r, commentPr: () => { throw new Error("418"); } }, "801", "s1")).toThrow("418");
    expect(readPrAcceptState(r)).toEqual({ prs: {} });
  });

  it("写文件失败只警告不抛（评论已发，次数不丢）", () => {
    const warns: string[] = [];
    recordAccepted(
      { root: root(), commentPr: () => {}, writeState: () => { throw new Error("disk full"); }, warn: (s) => warns.push(s) },
      "801",
      "s1",
    );
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("pr-accept.json");
  });

  it("写回时保留已有 results（不把它丢掉）（验收标准 2）", () => {
    const r = root();
    const results = [{ sha: "s1", verdict: "merge" as const, at: "2026-12-10T09:00:00.000Z", report: "门槛全过" }];
    writePrAcceptState(r, { prs: { "801": { shas: ["s1"], results }, "802": { shas: ["x"] } } });
    recordAccepted({ root: r, commentPr: () => {} }, "801", "s2");
    expect(readPrAcceptState(r)).toEqual({ prs: { "801": { shas: ["s1", "s2"], results }, "802": { shas: ["x"] } } });
  });
});

describe("recordVerdict：只写文件、不发评论 / recordVerdict: file only, no comment", () => {
  it("把结论追加进 results，不动 shas、别的 PR 不动（验收标准 2）", () => {
    const r = root();
    writePrAcceptState(r, { prs: { "801": { shas: ["s1"], results: [{ sha: "s1", verdict: "merge", at: "2026-12-10T09:00:00.000Z" }] }, "802": { shas: ["x"] } } });
    recordVerdict({ root: r, now: () => "2026-12-11T09:00:00.000Z" }, "801", "s2", "conflict", "2 个文件冲突");
    expect(readPrAcceptState(r)).toEqual({
      prs: {
        "801": {
          shas: ["s1"],
          results: [
            { sha: "s1", verdict: "merge", at: "2026-12-10T09:00:00.000Z" },
            { sha: "s2", verdict: "conflict", at: "2026-12-11T09:00:00.000Z", report: "2 个文件冲突" },
          ],
        },
        "802": { shas: ["x"] },
      },
    });
  });

  it("冲突不进 shas（不占次数额度），没记录过的 PR 也能记（验收标准 2）", () => {
    const r = root();
    recordVerdict({ root: r, now: () => "2026-12-11T10:00:00.000Z" }, "803", "t1", "conflict");
    expect(readPrAcceptState(r)).toEqual({ prs: { "803": { shas: [], results: [{ sha: "t1", verdict: "conflict", at: "2026-12-11T10:00:00.000Z" }] } } });
  });

  it("不带 report 时结果里没有 report 键", () => {
    const r = root();
    recordVerdict({ root: r, now: () => "2026-12-11T11:00:00.000Z" }, "801", "s1", "revise");
    expect(readPrAcceptState(r)).toEqual({ prs: { "801": { shas: [], results: [{ sha: "s1", verdict: "revise", at: "2026-12-11T11:00:00.000Z" }] } } });
  });

  it("带 humanMerge 时写进记录，空数组也写；不带时没有 humanMerge 键（#718）", () => {
    const r = root();
    recordVerdict({ root: r, now: () => "t1" }, "801", "s1", "merge", "好", ["package.json", "pnpm-lock.yaml"]);
    recordVerdict({ root: r, now: () => "t2" }, "801", "s2", "merge", "好", []);
    recordVerdict({ root: r, now: () => "t3" }, "801", "s3", "conflict");
    expect(readPrAcceptState(r).prs["801"]?.results).toEqual([
      { sha: "s1", verdict: "merge", at: "t1", report: "好", humanMerge: ["package.json", "pnpm-lock.yaml"] },
      { sha: "s2", verdict: "merge", at: "t2", report: "好", humanMerge: [] },
      { sha: "s3", verdict: "conflict", at: "t3" },
    ]);
  });

  it("写文件失败只警告不抛（结论没记下，但不挂调用方）", () => {
    const warns: string[] = [];
    recordVerdict(
      { root: root(), writeState: () => { throw new Error("disk full"); }, warn: (s) => warns.push(s), now: () => "2026-12-11T12:00:00.000Z" },
      "801",
      "s1",
      "human",
    );
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("pr-accept.json");
  });
});

describe("gatherPrAcceptance：平台支持与失败路径 / gatherPrAcceptance: host support and failures", () => {
  /** gather 的依赖，未覆盖时作者可信、无已验记录。 / gather's deps: a trusted author and no record unless overridden. */
  const gatherDeps = (
    over: Partial<Parameters<typeof gatherPrAcceptance>[0]> = {},
  ): Parameters<typeof gatherPrAcceptance>[0] => ({
    listAllOpenPrs: () => [pr("801")],
    isTrusted: (a: Author) => a.login === "alice",
    trustedLabelOk: () => true,
    hostComments: () => [],
    root: root(),
    labels: { noAccept: "sandcastle:no-accept", trusted: "sandcastle:trusted" },
    log: () => {},
    warn: () => {},
    ...over,
  });

  it("listAllOpenPrs 缺省（GitLab / 自定义 forge）返回空并 log 一行", () => {
    const logs: string[] = [];
    const r = gatherPrAcceptance(gatherDeps({ listAllOpenPrs: undefined, log: (s) => logs.push(s) }));
    expect(r).toEqual({ candidates: [], skipped: [], overLimit: [] });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("PR 验收");
  });

  it("listAllOpenPrs 抛错（GitHub 到 200 条会抛）告警并返回空", () => {
    const warns: string[] = [];
    const r = gatherPrAcceptance(gatherDeps({ listAllOpenPrs: () => { throw new Error("limit"); }, warn: (s) => warns.push(s) }));
    expect(r).toEqual({ candidates: [], skipped: [], overLimit: [] });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("limit");
  });

  it("被便宜过滤挡掉的 PR 不读评论，过掉的才读", () => {
    const comments = vi.fn((_id: string) => []);
    const r = gatherPrAcceptance(gatherDeps({ listAllOpenPrs: () => [pr("801", { fromFork: true }), pr("802")], hostComments: comments }));
    expect(r.skipped).toEqual([{ id: "801", reason: "fork" }]);
    expect(r.candidates).toEqual([{ id: "802", branch: "feature/x", headSha: "sha-802", base: "main", body: "", closingIssues: [], remedyTried: false }]);
    expect(comments.mock.calls.map((c) => c[0])).toEqual(["802"]);
  });

  it("已验次数 = 标记评论 ∪ 文件：文件丢了（评论里 5 个）上限照样生效", () => {
    const r = root();
    const shas = ["s1", "s2", "s3", "s4", "s5"];
    const out = gatherPrAcceptance(gatherDeps({ root: r, hostComments: () => shas.map(prAcceptMarker) }));
    expect(out.overLimit).toEqual([{ id: "801", count: 5, noticed: false }]);
  });

  it("文件里多出的也算（发评论失败、写文件成功），只会更严", () => {
    const r = root();
    writePrAcceptState(r, { prs: { "801": { shas: ["s1", "s2", "s3", "s4"] } } });
    const out = gatherPrAcceptance(gatherDeps({ root: r, hostComments: () => [prAcceptMarker("s5")] }));
    expect(out.overLimit).toEqual([{ id: "801", count: 5, noticed: false }]);
  });

  it("宿主机评论里有 over-limit 标记 → noticed: true，没有 → false（#723：超限评论只发一次）", () => {
    const r = root();
    const shas = ["s1", "s2", "s3", "s4", "s5"].map(prAcceptMarker);
    const withMark = gatherPrAcceptance(gatherDeps({ root: r, hostComments: () => [...shas, `议题卡住了……\n\n${PR_ACCEPT_OVER_LIMIT_MARK}`] }));
    expect(withMark.overLimit).toEqual([{ id: "801", count: 5, noticed: true }]);
    const withoutMark = gatherPrAcceptance(gatherDeps({ root: r, hostComments: () => shas }));
    expect(withoutMark.overLimit).toEqual([{ id: "801", count: 5, noticed: false }]);
  });

  it("over-limit 标记不计入已验次数（不能以 pr-accept@ 前缀开头，否则会把自己算一次）", () => {
    const r = root();
    const out = gatherPrAcceptance(gatherDeps({ root: r, hostComments: () => [PR_ACCEPT_OVER_LIMIT_MARK] }));
    expect(out.candidates).toEqual([{ id: "801", branch: "feature/x", headSha: "sha-801", base: "main", body: "", closingIssues: [], remedyTried: false }]);
    expect(PR_ACCEPT_OVER_LIMIT_MARK.startsWith(PR_ACCEPT_MARK_PREFIX)).toBe(false);
  });

  it("宿主机评论有当前 head SHA 的补救标记 → 该候选 remedyTried: true，评论只读一次（#744）", () => {
    const r = root();
    const comments = vi.fn(() => [prAcceptRemedyMarker("sha-801")]);
    const out = gatherPrAcceptance(gatherDeps({ root: r, hostComments: comments }));
    expect(out.candidates).toEqual([{ id: "801", branch: "feature/x", headSha: "sha-801", base: "main", body: "", closingIssues: [], remedyTried: true }]);
    expect(comments).toHaveBeenCalledTimes(1);
  });

  it("旧 SHA 有补救标记、新 SHA 没有：新 SHA 照常成为候选、remedyTried: false，补救标记不计入已验次数（验收标准 3）", () => {
    const r = root();
    const out = gatherPrAcceptance(
      gatherDeps({
        root: r,
        listAllOpenPrs: () => [pr("801", { headSha: "sha-new" })],
        // 5 个补救标记：要是计次就该超限了（补救不占次数额度，#663 决定第 1 条）。
        // 5 remedy markers: they'd mean over limit if they charged the count (a remedy charges none of the cap, #663 decision 1).
        hostComments: () => ["sha-1", "sha-2", "sha-3", "sha-4", "sha-old"].map(prAcceptRemedyMarker),
      }),
    );
    expect(out.candidates).toEqual([{ id: "801", branch: "feature/x", headSha: "sha-new", base: "main", body: "", closingIssues: [], remedyTried: false }]);
    expect(out.overLimit).toEqual([]);
  });

  it("评论与文件重叠的只数一次", () => {
    const r = root();
    writePrAcceptState(r, { prs: { "801": { shas: ["s1", "s2", "s3"] } } });
    const out = gatherPrAcceptance(gatherDeps({ root: r, hostComments: () => ["s1", "s2"].map(prAcceptMarker) }));
    expect(out.candidates).toEqual([{ id: "801", branch: "feature/x", headSha: "sha-801", base: "main", body: "", closingIssues: [], remedyTried: false }]);
  });

  it("读评论抛错按查不到挡住这个 PR，不挂整轮", () => {
    const warns: string[] = [];
    const out = gatherPrAcceptance(
      gatherDeps({ listAllOpenPrs: () => [pr("801"), pr("802")], hostComments: (id) => (id === "801" ? (() => { throw new Error("gh down"); })() : []), warn: (s) => warns.push(s) }),
    );
    expect(out.skipped).toEqual([{ id: "801", reason: "lookup" }]);
    expect(out.candidates).toEqual([{ id: "802", branch: "feature/x", headSha: "sha-802", base: "main", body: "", closingIssues: [], remedyTried: false }]);
  });
});

describe("prClaimKey：验收认领的键 / prClaimKey: the acceptance claim key", () => {
  it("PR 号加 pr- 前缀，与议题号的认领键区分开（本进程 claimed 集合用；PR 上的评论格式照旧）", () => {
    expect(prClaimKey("12")).toBe("pr-12");
  });
});

describe("formatPrAcceptance：终端行 / formatPrAcceptance: terminal lines", () => {
  it("候选、跳过原因、超限各一行，全空没有行", () => {
    const r = {
      candidates: [{ id: "801", branch: "feature/x", headSha: "abcdef1234", base: "main", body: "", closingIssues: [], remedyTried: false }],
      skipped: [{ id: "802", reason: "fork" as const }, { id: "803", reason: "untrusted" as const }],
      overLimit: [{ id: "804", count: 5, noticed: false }],
    };
    expect(formatPrAcceptance(r)).toEqual([
      "  PR 验收候选 #801：feature/x（head abcdef1）",
      "  PR 验收跳过 #802：fork 开的 PR",
      "  PR 验收跳过 #803：作者不可信且没有 trusted 标签",
      "  PR 验收超限 #804：已验 5 次（上限 5）",
    ]);
    expect(formatPrAcceptance({ candidates: [], skipped: [], overLimit: [] })).toEqual([]);
  });

  it("英文文案随终端语言", () => {
    setTermLanguage("en", {});
    const lines = formatPrAcceptance({
      candidates: [{ id: "801", branch: "feature/x", headSha: "abcdef1234", base: "main", body: "", closingIssues: [], remedyTried: false }],
      skipped: [{ id: "802", reason: "fork" }],
      overLimit: [{ id: "804", count: 5, noticed: false }],
    });
    expect(lines[0]).toBe("  PR acceptance candidate #801: feature/x (head abcdef1)");
    expect(lines[1]).toBe("  PR acceptance skipped #802: opened from a fork");
    expect(lines[2]).toBe("  PR acceptance over limit #804: accepted 5 times (cap 5)");
    setTermLanguage("zh", {});
  });
});
