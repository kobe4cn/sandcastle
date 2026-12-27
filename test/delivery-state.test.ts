// 交付标记与本地交付状态（S08a，#258）：标记评论往返、交付 ID、恢复判定、本地状态读写。
// Delivery marks and the local delivery state (S08a, #258): marker comment round trips, delivery ids, the resume decision, local state I/O.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  abandonClosedDeliveries, applyRequest, cancelledLocal, crashIf, crashPointFrom, DELIVERY_MARK_PREFIX, deliveryDecision, deliveryEndComment, deliveryStartComment, endedLocal,
  controllerExitAt, interruptForeignDeliveries,
  listCurrentDeliveries, listDeliveryHistory, markSlotState, newDeliveryId, parseDeliveries, prDecision, readDeliveryState, saveDeliveryState, writeJsonAtomic,
  type CrashPoint, type DeliveryState,
} from "../src/delivery-state.ts";
import type { FailureEvent } from "../src/events.ts";
import { messages } from "../src/i18n.ts";
import { setTermLanguage } from "../src/term.ts";

const zh = messages("zh");
const en = messages("en");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "delivery-state-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setTermLanguage("zh", {});
  vi.restoreAllMocks();
});

/** 一份字段齐全的本地状态（可选字段都带上）。 / A fully populated local state (every optional field present). */
const full = (root: string): DeliveryState => ({
  repo: root,
  issue: "258",
  delivery: "258-20261129040735",
  attempt: 2,
  phase: "gate",
  phaseResult: "running",
  attempts: 2,
  baseSha: "b".repeat(40),
  headSha: "a".repeat(40),
  reviewedSha: "a".repeat(40),
  env: { imageId: "sha256:abc", arch: "arm64", toolchain: "t1", config: "c1" },
  resource: { providerId: "podman", owner: "host", heartbeatAt: "2026-11-29T04:07:35Z" },
  artifacts: [{ manifestPath: ".sandcastle/artifacts/258/m.json", sha: "0".repeat(40) }],
  pr: { id: "312", state: "open" },
  services: ["sp_abc123_316_20261129123456_aabb"],
});

describe("delivery-state", () => {
  it.each([zh, en])("开始 / 结束标记评论 → parseDeliveries 往返一致，首行是带交付 ID 的标记", (m) => {
    const start = deliveryStartComment("258-20261129040735", m);
    expect(start.split("\n")[0]).toBe(`${DELIVERY_MARK_PREFIX}258-20261129040735 start -->`);
    expect(parseDeliveries([start])).toEqual({ id: "258-20261129040735", ended: false });
    for (const outcome of ["ok", "failed"] as const) {
      const end = deliveryEndComment("258-20261129040735", outcome, m);
      expect(end.split("\n")[0]).toBe(`${DELIVERY_MARK_PREFIX}258-20261129040735 end ${outcome} -->`);
      expect(parseDeliveries([end])).toEqual({ id: "258-20261129040735", ended: true });
    }
  });

  it("有多条评论时取最后一条交付标记，普通评论和别的标记不算", () => {
    const first = deliveryStartComment("258-1", zh);
    const second = deliveryStartComment("258-2", zh);
    expect(parseDeliveries([first, "<!-- sandcastle:reviewed@abc -->\n说明", second, "普通评论"])).toEqual({ id: "258-2", ended: false });
    expect(parseDeliveries([first, "普通评论", deliveryEndComment("258-1", "ok", zh)])).toEqual({ id: "258-1", ended: true });
  });

  it("没有交付标记、或最后一条解析不了时返回 null（fail-closed）", () => {
    expect(parseDeliveries([])).toBeNull();
    expect(parseDeliveries(["普通评论"])).toBeNull();
    expect(parseDeliveries(["<!-- sandcastle:delivery@258-1 start --> 后面有人把首行改坏了"])).toEqual({ id: "258-1", ended: false });
    // 首行格式不对：当作没有标记，宁可开新交付也不拿不确定的数据续跑。
    // A malformed first line counts as no marks: better a new delivery than continuing on uncertain data.
    expect(parseDeliveries([`${DELIVERY_MARK_PREFIX}258-1 开始 -->`])).toBeNull();
    expect(parseDeliveries([`${DELIVERY_MARK_PREFIX}258-1 end 也许 -->`])).toBeNull();
    expect(parseDeliveries([`${DELIVERY_MARK_PREFIX}258-1 start`])).toBeNull();
  });

  it("newDeliveryId：议题号-UTC 时间 yyyymmddHHMMss", () => {
    expect(newDeliveryId("258", new Date(Date.UTC(2026, 10, 29, 4, 7, 35)))).toBe("258-20261129040735");
    expect(newDeliveryId("7", new Date(Date.UTC(2026, 0, 2, 3, 4, 5)))).toBe("7-20260102030405");
  });

  it("deliveryDecision：有开始无结束续用同一交付；已结束或没有标记开新交付", () => {
    const open = { id: "258-1", ended: false };
    const ended = { id: "258-1", ended: true };
    expect(deliveryDecision(open, null, full(dir).headSha)).toEqual({ kind: "continue", id: "258-1" });
    expect(deliveryDecision(ended, full(dir), full(dir).headSha)).toEqual({ kind: "new" });
    expect(deliveryDecision(null, full(dir), full(dir).headSha)).toEqual({ kind: "new" });
  });

  it("deliveryDecision：本地状态对得上才跟着续用，交付 ID 或 headSha 不符就忽略", () => {
    const open = { id: "258-1", ended: false };
    const matching = { ...full(dir), delivery: "258-1" };
    expect(deliveryDecision(open, matching, matching.headSha)).toEqual({ kind: "continue", id: "258-1", local: matching });
    // 交付 ID 对不上（标记是另一条交付） / The delivery id belongs to another delivery
    expect(deliveryDecision(open, full(dir), full(dir).headSha)).toEqual({ kind: "continue", id: "258-1" });
    // headSha 对不上（分支被推过） / The headSha doesn't match (the branch was pushed)
    expect(deliveryDecision(open, matching, "f".repeat(40))).toEqual({ kind: "continue", id: "258-1" });
  });

  it("本地状态里的「结论性」字段不进决策：phaseResult ok / reviewedSha / pr 都不影响续跑还是新开（验收标准 3）", () => {
    const open = { id: "258-1", ended: false };
    const endedMark = { id: "258-1", ended: true };
    // 本地状态说自己「成功过」（门槛、评审、PR 全有）：决策照样只看 forge 上的标记，不带出任何「已通过」结论。
    // The local state claims success (gate, review, PR all present): the decision still looks only at the forge marks and never carries a "passed" conclusion out.
    const rosy = { ...full(dir), delivery: "258-1", phaseResult: "ok" };
    expect(deliveryDecision(open, rosy, rosy.headSha)).toEqual({ kind: "continue", id: "258-1", local: rosy });
    expect(deliveryDecision(endedMark, rosy, rosy.headSha)).toEqual({ kind: "new" });
    expect(deliveryDecision(null, rosy, rosy.headSha)).toEqual({ kind: "new" });
  });

  it("endedLocal（#851）：标记与本地交付 ID 对得上且还没结束 → phase 写 ended、phaseResult 写 outcome", () => {
    const marks = { id: "258-20261129040735", ended: true };
    const local = { ...full(dir), delivery: "258-20261129040735" };
    expect(endedLocal(marks, local, "ok")).toEqual({ ...local, phase: "ended", phaseResult: "ok" });
    expect(endedLocal(marks, local, "failed")).toEqual({ ...local, phase: "ended", phaseResult: "failed" });
  });

  it("endedLocal（#851）：已 ended、交付 ID 不符、marks 或 local 为 null 都返回 null，不写盘", () => {
    const marks = { id: "258-20261129040735", ended: true };
    // 已经 ended：幂等，不重写（endDeliveryMark 重复调不改记录）/ Already ended: idempotent (repeat calls of endDeliveryMark leave the record alone)
    const ended = { ...full(dir), delivery: "258-20261129040735", phase: "ended", phaseResult: "ok" };
    expect(endedLocal(marks, ended, "failed")).toBeNull();
    // 交付 ID 不符（标记是另一条交付）/ The delivery id belongs to another delivery
    expect(endedLocal(marks, { ...full(dir), delivery: "258-999" }, "ok")).toBeNull();
    // 没有标记、或没有本地状态（状态丢了按没有，fail-closed）/ No marks, or no local state (a lost state counts as none, fail-closed)
    expect(endedLocal(null, full(dir), "ok")).toBeNull();
    expect(endedLocal(marks, null, "ok")).toBeNull();
  });

  it("endedLocal（#1159 评审）：启动收尾成 interrupted 的已结束记录可以覆盖，endDeliveryMark 用最终结果补写（ok / failed）", () => {
    const marks = { id: "258-20261129040735", ended: false };
    // 启动收尾后的记录：phase ended、phaseResult interrupted、交付 ID 保留。带 merging 标签的议题重启后由
    // resumeMerging / resumeLand 接着做完，endDeliveryMark 拿最终结果来补，以最终结果为准。
    // A record after the startup close-out: phase ended, phaseResult interrupted, delivery id kept. A merging-labelled
    // ticket resumes through resumeMerging / resumeLand after a restart, and endDeliveryMark patches it with the final
    // result — the final outcome wins.
    const interrupted = { ...full(dir), delivery: "258-20261129040735", phase: "ended", phaseResult: "interrupted" };
    expect(endedLocal(marks, interrupted, "ok")).toEqual({ ...interrupted, phase: "ended", phaseResult: "ok" });
    expect(endedLocal(marks, interrupted, "failed")).toEqual({ ...interrupted, phase: "ended", phaseResult: "failed" });
    // 结束标记已在议题上的幂等补写（重启前写过、resume 路径没经过 land）同样能覆盖。
    // The idempotent rewrite (an end mark already on the ticket from before the restart) covers it the same way.
    expect(endedLocal({ ...marks, ended: true }, interrupted, "ok")).toEqual({ ...interrupted, phase: "ended", phaseResult: "ok" });
  });

  it("endedLocal（#1159 评审）：其余已结束记录照旧不覆盖（ok / failed / abandoned），只 interrupted 能盖", () => {
    const marks = { id: "258-20261129040735", ended: true };
    // 交付正常走完或已标放弃的记录是终点，任何 outcome 都不改写。 / A delivery that ran to its end or was abandoned is final; no outcome rewrites it.
    for (const result of ["ok", "failed", "abandoned"]) {
      const ended = { ...full(dir), delivery: "258-20261129040735", phase: "ended", phaseResult: result };
      expect(endedLocal(marks, ended, "ok")).toBeNull();
      expect(endedLocal(marks, ended, "failed")).toBeNull();
    }
  });

  it("cancelledLocal（#1159 评审）：phaseResult 为 cancelled 就算取消，phase 不再看——{ended, cancelled} 也认出", () => {
    /** 造一条带指定阶段 / 结果的完整记录（真实记录的形状）。 / A full record with the given phase and result (a real record's shape). */
    const rec = (phase: string, phaseResult: string): DeliveryState => ({ ...full(dir), phase, phaseResult });
    // 启动收尾成 {ended, interrupted} 之后恢复合并途中被取消：取消路径只改 phaseResult，记录落在
    // {ended, cancelled}，一样要被 plan 跳过、等 retry / resume。
    // Cancelled during a resumed merge after the startup close-out left {ended, interrupted}: the cancel path only
    // rewrites phaseResult, the record lands as {ended, cancelled}, and plan must still skip it until retry / resume.
    expect(cancelledLocal(rec("ended", "cancelled"))).toBe(true);
    expect(cancelledLocal(rec("gate", "cancelled"))).toBe(true);
    // 正常走完（ok / failed）和启动收尾（interrupted）不是取消。 / A delivery that ran to its end (ok / failed) and the startup close-out (interrupted) are not cancellations.
    expect(cancelledLocal(rec("ended", "ok"))).toBe(false);
    expect(cancelledLocal(rec("ended", "failed"))).toBe(false);
    expect(cancelledLocal(rec("ended", "interrupted"))).toBe(false);
    // 本地状态读不回按没取消（fail-closed 不放行，只会多跑）。 / An unreadable local state counts as not cancelled (fail-closed towards an extra run, never a gate bypass).
    expect(cancelledLocal(null)).toBe(false);
  });

  describe("prDecision（S08b：建 PR 前对账，forge 优先）", () => {
    /** 本地状态带 PR 号（full 的形状）/ A local state with a PR number (full's shape) */
    const withPr = full("r");
    /** 本地状态没记 PR / A local state without a recorded PR */
    const noPr = { ...full("r"), pr: undefined };

    it("forge 有 open PR 就沿用：本地记没记 PR、记的是不是同一个都不影响（验收标准：不重复开 PR）", () => {
      expect(prDecision("312", undefined, withPr)).toEqual({ kind: "reuse", id: "312" });
      expect(prDecision("312", undefined, noPr)).toEqual({ kind: "reuse", id: "312" });
      expect(prDecision("312", undefined, null)).toEqual({ kind: "reuse", id: "312" });
      // 本地记的 PR 号和 forge 上的 open 不是同一个：照样以 forge 为准（ADR 0009）
      // The local PR number differs from the forge's open one: the forge still wins (ADR 0009)
      expect(prDecision("77", undefined, { ...withPr, pr: { id: "312", state: "open" } })).toEqual({ kind: "reuse", id: "77" });
    });

    it("forge 只有 merged PR 时按已合并处理，本地记没记 PR 都一样（验收标准：不推送、不新建）", () => {
      expect(prDecision(undefined, "300", withPr)).toEqual({ kind: "merged", id: "300" });
      expect(prDecision(undefined, "300", noPr)).toEqual({ kind: "merged", id: "300" });
      expect(prDecision(undefined, "300", null)).toEqual({ kind: "merged", id: "300" });
    });

    it("forge 上 open / merged 都没有就新建：本地记过 PR 号的放进 stale 供日志，本地没记（字段没有或整个状态没有）就不带", () => {
      expect(prDecision(undefined, undefined, withPr)).toEqual({ kind: "create", stale: "312" });
      expect(prDecision(undefined, undefined, noPr)).toEqual({ kind: "create" });
      expect(prDecision(undefined, undefined, null)).toEqual({ kind: "create" });
    });

    it("open 和 merged 同时有（老 PR 合过后分支上又开了新 PR）：取 open 沿用，不当作已合并", () => {
      expect(prDecision("312", "300", withPr)).toEqual({ kind: "reuse", id: "312" });
    });
  });

  describe("crashIf（S08d：SANDCASTLE_CRASH_AT 强制中断点）", () => {
    /** 四个中断点，测试里挨个用。 / The four crash points, exercised one by one. */
    const points = ["implement", "review", "gate", "pr"] as const satisfies readonly CrashPoint[];

    it("四个点命中时先打一行日志、再以 70 调 exit（验收标准：非零退出）", () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      for (const point of points) {
        const exit = vi.fn();
        crashIf(point, { SANDCASTLE_CRASH_AT: point }, exit);
        expect(exit, point).toHaveBeenCalledTimes(1);
        expect(exit, point).toHaveBeenCalledWith(70);
        expect(String(log.mock.calls.at(-1)?.[0]), point).toContain(`SANDCASTLE_CRASH_AT=${point}`);
      }
    });

    it("未设置、设成别的点、设成空串时都不退出、不警告", () => {
      const exit = vi.fn();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      crashIf("gate", {}, exit);
      crashIf("gate", { SANDCASTLE_CRASH_AT: "review" }, exit);
      crashIf("gate", { SANDCASTLE_CRASH_AT: "" }, exit);
      expect(exit).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it("crashPointFrom 只认四个值：命中返回该值，未设置返回 undefined，空串也不警告", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(crashPointFrom({})).toBeUndefined();
      expect(crashPointFrom({ SANDCASTLE_CRASH_AT: "" })).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      for (const point of points) expect(crashPointFrom({ SANDCASTLE_CRASH_AT: point }), point).toBe(point);
    });

    it("非法值：crashPointFrom 返回 undefined 并警告一次（带原值），crashIf 不退出", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(crashPointFrom({ SANDCASTLE_CRASH_AT: "deploy" })).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("deploy");
      const exit = vi.fn();
      crashIf("gate", { SANDCASTLE_CRASH_AT: "deploy" }, exit);
      expect(exit).not.toHaveBeenCalled();
    });

    it("英文文案：命中时的日志是英文（setTermLanguage(\"en\")）", () => {
      setTermLanguage("en", {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      crashIf("gate", { SANDCASTLE_CRASH_AT: "gate" }, vi.fn());
      expect(String(log.mock.calls[0]?.[0])).toContain("crashing on purpose");
    });
  });

  describe("applyRequest（S10d，#281：retry / resume 请求消费后的状态变换，纯函数）", () => {
    it("retry：attempt、attempts 各 +1，阶段回起点 implement、结果 running、带 pending；其余字段原样（验收标准 1）", () => {
      const s = full(dir);
      const r = applyRequest("retry", s);
      expect(r).toEqual({ ...s, attempt: 3, attempts: 3, phase: "implement", phaseResult: "running", pending: "retry" });
      // 已取消的状态（cancel 留下的）也照这个变换：跳过随 phaseResult running 解除。 / A cancelled state (left by cancel) transforms the same way: the skip lifts with phaseResult running.
      expect(applyRequest("retry", { ...s, phaseResult: "cancelled" }).phaseResult).toBe("running");
    });

    it("resume：尝试号不变、带 pending；已取消的 phaseResult 改回 running（好解除 plan 的跳过），其余不变（验收标准 2）", () => {
      const s = full(dir);
      expect(applyRequest("resume", s)).toEqual({ ...s, pending: "resume" });
      expect(applyRequest("resume", { ...s, phaseResult: "cancelled" })).toEqual({ ...s, phaseResult: "running", pending: "resume" });
      // 阶段保持原值（恢复路径接着判）。 / The phase keeps its value (the resume path judges from there).
      expect(applyRequest("resume", { ...s, phase: "gate" }).phase).toBe("gate");
    });

    it("retry 不覆盖旧记录：先存第 1 次尝试，再存 applyRequest 的结果，旧历史文件内容不变、runs 两次尝试都在（验收标准 1）", () => {
      const first: DeliveryState = { ...full(dir), attempt: 1, attempts: 1, phase: "gate", phaseResult: "cancelled" };
      saveDeliveryState(dir, first);
      const file = join(dir, ".sandcastle/logs/deliveries/258", "258-20261129040735-1.json");
      const before = readFileSync(file, "utf8");
      saveDeliveryState(dir, applyRequest("retry", first));
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(readDeliveryState(dir, "258")).toMatchObject({ attempt: 2, attempts: 2, phase: "implement", phaseResult: "running", pending: "retry" });
      expect(listDeliveryHistory(dir).map((h) => h.attempt)).toEqual([1, 2]);
    });

    it("pending 字段可校验往返：合法值读得回，别的值按坏状态返回 null（fail-closed）", () => {
      saveDeliveryState(dir, applyRequest("resume", full(dir)));
      expect(readDeliveryState(dir, "258")).toMatchObject({ pending: "resume" });
      const file = join(dir, ".sandcastle/logs/deliveries/258.json");
      writeFileSync(file, JSON.stringify({ ...full(dir), pending: "reboot" }));
      expect(readDeliveryState(dir, "258")).toBeNull();
    });
  });

  it("saveDeliveryState → readDeliveryState 往返一致，落在 .sandcastle/logs/deliveries/<议题号>.json", () => {
    saveDeliveryState(dir, full(dir));
    expect(existsSync(join(dir, ".sandcastle/logs/deliveries/258.json"))).toBe(true);
    expect(readDeliveryState(dir, "258")).toEqual(full(dir));
    // 只写必填字段也能读回（可选字段都是 undefined） / Required fields only also read back (optionals all undefined)
    const minimal: DeliveryState = { ...full(dir), env: undefined, resource: undefined, artifacts: undefined, pr: undefined, reviewedSha: undefined };
    saveDeliveryState(dir, { ...minimal, issue: "259", delivery: "259-1" });
    expect(readDeliveryState(dir, "259")).toEqual({ ...minimal, issue: "259", delivery: "259-1" });
  });

  it("artifacts 指向清单路径和校验值（S08c），多条（多次收集）往返一致", () => {
    // gateAndCollect 每拿到一份清单就追加一条：本地状态记的是清单路径加它自己的 sha256。 / gateAndCollect appends one entry per manifest: the local state records the manifest path plus its own sha256.
    const state: DeliveryState = {
      ...full(dir),
      artifacts: [
        { manifestPath: join(dir, ".sandcastle/artifacts/258/258-20261129040735/1/manifest.json"), sha: "f".repeat(64) },
        { manifestPath: join(dir, ".sandcastle/artifacts/258/258-20261129040735/2/manifest.json"), sha: "0".repeat(64) },
      ],
    };
    saveDeliveryState(dir, state);
    expect(readDeliveryState(dir, "258")).toEqual(state);
  });

  // artifacts 的签名（#410，#375 决定 1A）：sig / publicKey 可选——带（collectBrowserCheck 签上了）与不带（签
  // 不上、或 #410 之前的旧记录）都要能读回。/ The artifacts signature (#410, #375's decision 1A): sig /
  // publicKey are optional — with them (collectBrowserCheck signed) and without (signing failed, or a record
  // predating #410) both read back.
  it("artifacts 带 sig / publicKey（#410）往返一致；只带 sig 的一半和都不带的旧项混写也照样能读（判定交给 manifestSignature）", () => {
    const state: DeliveryState = {
      ...full(dir),
      artifacts: [
        { manifestPath: join(dir, ".sandcastle/artifacts/258/258-20261129040735/2/manifest.json"), sha: "f".repeat(64), sig: "c2ln", publicKey: "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n" },
        { manifestPath: join(dir, ".sandcastle/artifacts/258/258-20261129040735/1/manifest.json"), sha: "0".repeat(64) },
        { manifestPath: join(dir, ".sandcastle/artifacts/258/258-20261129040735/3/manifest.json"), sha: "a".repeat(64), sig: "c2ln" },
      ],
    };
    saveDeliveryState(dir, state);
    expect(readDeliveryState(dir, "258")).toEqual(state);
  });

  it("services 记本议题建过的租户名（S07c，ADR 0011）：多个名字往返一致", () => {
    const state: DeliveryState = { ...full(dir), services: ["sp_abc123_316_20261129123456_aabb", "sp_abc123_316_20261129123457_ccdd"] };
    saveDeliveryState(dir, state);
    expect(readDeliveryState(dir, "258")).toEqual(state);
  });

  // 目标分支（ADR 0016）：目标不是 base 时才写这个键（startDelivery 的约定），带的时候必须是字符串。
  // The target branch (ADR 0016): the key is written only when the target isn't base (startDelivery's convention),
  // and it must be a string when present.
  it("targetBranch 记本议题的目标分支（ADR 0016）：往返一致", () => {
    const state: DeliveryState = { ...full(dir), targetBranch: "feature/x" };
    saveDeliveryState(dir, state);
    expect(readDeliveryState(dir, "258")).toEqual(state);
  });

  // 槽位状态（#1155 评审决定）：控制器把每个在跑交付此刻占不占执行槽位、以什么名义占，写进它已有的状态快照
  // （working 会话或门槛在跑 / gate-queued 排门槛队 / ci-waiting 等 CI，等 CI 不占槽位）。只记录、不拦截（ADR 0009）。
  // The slot state (#1155 review decision): the controller writes, into the delivery-state snapshot it already keeps,
  // whether each running delivery currently holds an execution slot and on what grounds (working = session or gate
  // running / gate-queued = waiting in the gate queue / ci-waiting = waiting for CI, which holds no slot). Recorded,
  // never enforced (ADR 0009).
  it("markSlotState（#1155）：三种槽位状态各写一次，读得回、历史副本同步（同 saveDeliveryState 的约定）", () => {
    for (const slotState of ["working", "gate-queued", "ci-waiting"] as const) {
      saveDeliveryState(dir, full(dir));
      markSlotState(dir, "258", slotState);
      expect(readDeliveryState(dir, "258")).toMatchObject({ phase: "gate", phaseResult: "running", slotState });
      expect(listDeliveryHistory(dir, "258").every((h) => h.slotState === slotState)).toBe(true);
    }
  });

  it("markSlotState（#1155）：已结束（ended）的记录不动——结束交付不占槽位，收尾记录保持原样", () => {
    const ended = { ...full(dir), phase: "ended", phaseResult: "ok", slotState: "ci-waiting" as const };
    saveDeliveryState(dir, ended);
    markSlotState(dir, "258", "working");
    expect(readDeliveryState(dir, "258")).toEqual(ended);
  });

  it("markSlotState（#1155）：状态文件不存在不抛、也不新建状态（本地状态可丢，ADR 0009）", () => {
    expect(() => markSlotState(dir, "258", "working")).not.toThrow();
    expect(readDeliveryState(dir, "258")).toBeNull();
    expect(existsSync(join(dir, ".sandcastle/logs/deliveries"))).toBe(false);
  });

  it("slotState 字段可校验往返：合法值读得回，别的值按坏状态返回 null（fail-closed）", () => {
    saveDeliveryState(dir, { ...full(dir), slotState: "ci-waiting" });
    expect(readDeliveryState(dir, "258")).toMatchObject({ slotState: "ci-waiting" });
    const file = join(dir, ".sandcastle/logs/deliveries/258.json");
    writeFileSync(file, JSON.stringify({ ...full(dir), slotState: "paused" }));
    expect(readDeliveryState(dir, "258")).toBeNull();
  });

  it("endedLocal（#1155）：写 ended 时去掉 slotState——结束的交付不占槽位，残留字段不让控制台误算占用", () => {
    const marked = { ...full(dir), slotState: "gate-queued" as const };
    const ended = endedLocal({ id: marked.delivery, ended: false }, marked, "ok");
    expect(ended).toMatchObject({ phase: "ended", phaseResult: "ok" });
    expect(ended?.slotState).toBeUndefined();
    expect(JSON.parse(JSON.stringify(ended))).not.toHaveProperty("slotState");
  });

  it("readDeliveryState：文件不存在、JSON 损坏、缺字段、类型不对、议题号对不上都返回 null", () => {
    expect(readDeliveryState(dir, "258")).toBeNull();
    const file = join(dir, ".sandcastle/logs/deliveries/258.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{ 坏的 JSON");
    expect(readDeliveryState(dir, "258")).toBeNull();
    const cases: [string, unknown][] = [
      ["缺 phase", { ...full(dir), phase: undefined }],
      ["缺 delivery", { ...full(dir), delivery: undefined }],
      ["缺 headSha", { ...full(dir), headSha: undefined }],
      ["attempt 不是数字", { ...full(dir), attempt: "2" }],
      ["attempts 不是数字", { ...full(dir), attempts: null }],
      ["reviewedSha 不是字符串", { ...full(dir), reviewedSha: 1 }],
      ["env.arch 不是字符串", { ...full(dir), env: { arch: 1 } }],
      ["resource 缺 owner", { ...full(dir), resource: { providerId: "p", heartbeatAt: "h" } }],
      ["artifacts 不是数组", { ...full(dir), artifacts: { manifestPath: "m" } }],
      ["artifacts 里缺 sha", { ...full(dir), artifacts: [{ manifestPath: "m" }] }],
      ["artifacts 里 sig 不是字符串", { ...full(dir), artifacts: [{ manifestPath: "m", sha: "s", sig: 1 }] }],
      ["artifacts 里 publicKey 不是字符串", { ...full(dir), artifacts: [{ manifestPath: "m", sha: "s", publicKey: null }] }],
      ["pr 缺 state", { ...full(dir), pr: { id: "312" } }],
      ["services 不是数组", { ...full(dir), services: "sp_a" }],
      ["services 里不是字符串", { ...full(dir), services: [1] }],
      ["targetBranch 不是字符串", { ...full(dir), targetBranch: 1 }],
      ["不是对象", "258-1"],
      ["议题号对不上", { ...full(dir), issue: "259" }],
    ];
    for (const [name, value] of cases) {
      writeFileSync(file, JSON.stringify(value));
      expect(readDeliveryState(dir, "258"), name).toBeNull();
    }
  });

  it("writeJsonAtomic：建目录、写完没有残留的 .tmp- 文件", () => {
    const p = join(dir, "nested", "deeper", "state.json");
    writeJsonAtomic(p, { a: 1 });
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ a: 1 });
    expect(readdirSync(dirname(p)).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it("saveDeliveryState 每次尝试另存一份历史：同一尝试重复写只一份，换尝试号旧记录不覆盖（验收标准 1）", () => {
    const first = full(dir);
    saveDeliveryState(dir, first);
    // 同一尝试再写（阶段推进）：覆盖的是同一份历史文件。 / Writing the same attempt again (a phase moved on): it overwrites the same history file.
    saveDeliveryState(dir, { ...first, phase: "gate", phaseResult: "ok" });
    expect(readdirSync(join(dir, ".sandcastle/logs/deliveries/258"))).toEqual(["258-20261129040735-2.json"]);
    const second: DeliveryState = { ...first, delivery: "258-20261129040741", attempt: 3, attempts: 3, phase: "ended" };
    saveDeliveryState(dir, second);
    expect(readdirSync(join(dir, ".sandcastle/logs/deliveries/258")).sort()).toEqual(["258-20261129040735-2.json", "258-20261129040741-3.json"]);
    // 历史里的第一份是同一尝试的最后一次写（gate / ok），不是最早那次。 / The first history entry is the same attempt's last write (gate / ok), not the earliest one.
    expect(listDeliveryHistory(dir)[0]).toMatchObject({ delivery: "258-20261129040735", attempt: 2, phase: "gate", phaseResult: "ok" });
    expect(listDeliveryHistory(dir)).toHaveLength(2);
    expect(listDeliveryHistory(dir, "259")).toEqual([]);
  });

  it("readDeliveryState 照旧返回当前状态：历史另存不改变现有行为（验收标准 1）", () => {
    const first = full(dir);
    saveDeliveryState(dir, first);
    const second: DeliveryState = { ...first, delivery: "258-20261129040741", attempt: 3, attempts: 3 };
    saveDeliveryState(dir, second);
    expect(readDeliveryState(dir, "258")).toEqual(second);
    expect(readDeliveryState(dir, "257")).toBeNull();
  });

  it("listDeliveryHistory：坏 JSON、字段不全、议题号对不上的文件和 .tmp- 残留都跳过，按 delivery、attempt 排序", () => {
    const base = join(dir, ".sandcastle/logs/deliveries/258");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "258-20261129040735-1.json"), "{ 坏的 JSON");
    writeFileSync(join(base, "258-20261129040736-1.json.tmp-123"), "");
    writeFileSync(join(base, "258-20261129040736-1.json"), JSON.stringify({ ...full(dir), issue: "259" }));
    writeFileSync(join(base, "258-20261129040737-1.json"), JSON.stringify({ ...full(dir), headSha: undefined }));
    writeFileSync(join(base, "258-20261129040738-2.json"), JSON.stringify({ ...full(dir), delivery: "258-20261129040738", attempt: 2, attempts: 2 }));
    writeFileSync(join(base, "258-20261129040738-1.json"), JSON.stringify({ ...full(dir), delivery: "258-20261129040738", attempt: 1, attempts: 1 }));
    const history = listDeliveryHistory(dir);
    expect(history.map((h) => [h.delivery, h.attempt])).toEqual([
      ["258-20261129040738", 1],
      ["258-20261129040738", 2],
    ]);
    // 目录整个不在（还没有任何历史）返回空数组。 / No directory at all (no history yet) gives an empty array.
    expect(listDeliveryHistory(join(dir, "empty"))).toEqual([]);
  });

  it("listDeliveryHistory 按交付 ID 尾部时间戳排：议题 9 较早的交付排在议题 10 较晚的前面，不按议题号字面序", () => {
    const minimal: DeliveryState = { ...full(dir), env: undefined, resource: undefined, artifacts: undefined, pr: undefined, reviewedSha: undefined };
    saveDeliveryState(dir, { ...minimal, issue: "10", delivery: "10-20261129040735", attempt: 1, attempts: 1 });
    saveDeliveryState(dir, { ...minimal, issue: "9", delivery: "9-20251129040735", attempt: 2, attempts: 2 });
    saveDeliveryState(dir, { ...minimal, issue: "9", delivery: "9-20251129040735", attempt: 1, attempts: 1 });
    expect(listDeliveryHistory(dir).map((h) => [h.delivery, h.attempt])).toEqual([
      ["9-20251129040735", 1],
      ["9-20251129040735", 2],
      ["10-20261129040735", 1],
    ]);
  });

  it("listCurrentDeliveries：只取 deliveries/*.json、跳过新增的 <议题>/ 子目录，坏文件跳过、按议题号排序", () => {
    const minimal: DeliveryState = { ...full(dir), env: undefined, resource: undefined, artifacts: undefined, pr: undefined, reviewedSha: undefined };
    saveDeliveryState(dir, { ...minimal, issue: "259", delivery: "259-20261129040735" });
    saveDeliveryState(dir, minimal);
    const base = join(dir, ".sandcastle/logs/deliveries");
    writeFileSync(join(base, "257.json"), "{ 坏的 JSON");
    writeFileSync(join(base, "256.json"), JSON.stringify({ ...minimal, issue: "255" }));
    const current = listCurrentDeliveries(dir);
    expect(current.map((c) => c.issue)).toEqual(["258", "259"]);
    expect(current[1]).toEqual({ ...minimal, issue: "259", delivery: "259-20261129040735" });
    // 目录不在时返回空数组，不抛。 / A missing directory gives an empty array, never a throw.
    expect(listCurrentDeliveries(join(dir, "empty"))).toEqual([]);
  });

  it("abandonClosedDeliveries：已关闭的未结束记录标 ended / abandoned 且历史副本同步，未关闭、在跑、已 ended 的不动", () => {
    const minimal: DeliveryState = { ...full(dir), env: undefined, resource: undefined, artifacts: undefined, pr: undefined, reviewedSha: undefined };
    const seed = (issue: string, extra: Partial<DeliveryState> = {}) =>
      saveDeliveryState(dir, { ...minimal, issue, delivery: `${issue}-20261129040735`, attempt: 1, attempts: 1, ...extra });
    seed("301"); // 已关闭且未结束：收尾。 / Closed and unfinished: closed out.
    seed("302"); // 未关闭：不动。 / Still open: untouched.
    seed("303"); // 本进程在跑：不动。 / Running in this process: untouched.
    seed("304", { phase: "ended", phaseResult: "ok" }); // 已结束：不重写。 / Already ended: not rewritten.
    // 把已结束记录的 mtime 定到纪元，用「文件没被重新写」断言不重写（内容相等区分不了）。 / Pin the ended
    // record's mtime to the epoch and assert "file not rewritten" via it (equal content can't tell).
    const endedFile = join(dir, ".sandcastle/logs/deliveries/304.json");
    utimesSync(endedFile, new Date(0), new Date(0));

    expect(abandonClosedDeliveries(dir, new Set(["303"]), (issue) => issue === "301")).toEqual(["301"]);

    const done = readDeliveryState(dir, "301")!;
    expect(done.phase).toBe("ended");
    expect(done.phaseResult).toBe("abandoned");
    // 其他字段保留。 / Every other field kept.
    expect(done.delivery).toBe("301-20261129040735");
    expect(done.attempt).toBe(1);
    expect(done.headSha).toBe(minimal.headSha);
    expect(done.repo).toBe(dir);
    // 历史副本也更新（saveDeliveryState 同时另存）。 / The history copy is updated too (saveDeliveryState's side file).
    const history = JSON.parse(readFileSync(join(dir, ".sandcastle/logs/deliveries/301/301-20261129040735-1.json"), "utf8")) as DeliveryState;
    expect(history.phase).toBe("ended");
    expect(history.phaseResult).toBe("abandoned");

    const open = readDeliveryState(dir, "302")!;
    expect(open.phase).toBe("gate");
    expect(open.phaseResult).toBe("running");
    const running = readDeliveryState(dir, "303")!;
    expect(running.phase).toBe("gate");
    expect(running.phaseResult).toBe("running");
    expect(statSync(endedFile).mtimeMs).toBe(0); // 没被重新写。 / Not rewritten.
    // 目录不在时返回空数组，不抛。 / A missing directory gives an empty array, never a throw.
    expect(abandonClosedDeliveries(join(dir, "empty"), new Set(), () => true)).toEqual([]);
  });

  it("interruptForeignDeliveries：旧控制器名下的未结束记录标 ended / interrupted 且历史副本同步，自己、在跑、已 ended 的不动，没有 resource 的老记录也收尾，本地已取消的不收尾（#1159）", () => {
    const minimal: DeliveryState = { ...full(dir), env: undefined, artifacts: undefined, pr: undefined, reviewedSha: undefined };
    const foreignOwner = "other-host:222:999";
    const selfOwner = "here:333:111";
    const seed = (issue: string, extra: Partial<DeliveryState> = {}) =>
      saveDeliveryState(dir, { ...minimal, issue, delivery: `${issue}-20261129040735`, attempt: 1, attempts: 1, ...extra });
    seed("311", { resource: { providerId: "podman", owner: foreignOwner, heartbeatAt: "2026-11-29T04:07:35Z" } }); // 旧控制器：收尾。 / Old controller: closed out.
    seed("312", { resource: { providerId: "podman", owner: selfOwner, heartbeatAt: "2026-11-29T04:07:35Z" } }); // 自己的：不动。 / Own: untouched.
    seed("313", { resource: { providerId: "podman", owner: foreignOwner, heartbeatAt: "2026-11-29T04:07:35Z" } }); // 本进程在跑：不动。 / Running in this process: untouched.
    seed("314", { phase: "ended", phaseResult: "ok", resource: { providerId: "podman", owner: foreignOwner, heartbeatAt: "2026-11-29T04:07:35Z" } }); // 已结束：不重写。 / Already ended: not rewritten.
    seed("315", { resource: undefined }); // 没有 resource 的老记录：按失效收尾。 / Old record without resource: stale, closed out.
    // 旧控制器名下本地已取消（sandpipe cancel）的记录：不收尾，留给 retry / resume。 / Locally cancelled under the old
    // controller (sandpipe cancel): not closed out, left for retry / resume.
    seed("316", { phaseResult: "cancelled", resource: { providerId: "podman", owner: foreignOwner, heartbeatAt: "2026-11-29T04:07:35Z" } });
    // 把已结束记录的 mtime 定到纪元，用「文件没被重新写」断言不重写。 / Pin the ended record's mtime to the epoch
    // and assert "file not rewritten" via it.
    const endedFile = join(dir, ".sandcastle/logs/deliveries/314.json");
    utimesSync(endedFile, new Date(0), new Date(0));
    const cancelledFile = join(dir, ".sandcastle/logs/deliveries/316.json");
    const cancelledBefore = readFileSync(cancelledFile, "utf8");

    // 返回值是被收尾记录收尾前的原样（含 issue / delivery / attempt，#1200：调用方要拿它补中断事件）。
    // / The return value is the closed-out records as they were before closing (issue / delivery / attempt
    // included; #1200: the caller needs them to backfill the interrupt event).
    const closedOut = interruptForeignDeliveries(dir, selfOwner, new Set(["313"]));
    expect(closedOut.map((s) => s.issue)).toEqual(["311", "315"]);
    expect(closedOut[0]).toMatchObject({ delivery: "311-20261129040735", attempt: 1, phase: "gate", phaseResult: "running" });

    const done = readDeliveryState(dir, "311")!;
    expect(done.phase).toBe("ended");
    // 不是 cancelled：cancelledLocally 会让议题一直被跳过、回不了队列。 / Not cancelled: cancelledLocally would
    // keep the ticket skipped, never back into the queue.
    expect(done.phaseResult).toBe("interrupted");
    expect(done.phaseResult).not.toBe("cancelled");
    // 其他字段保留（含旧控制器的 resource）。 / Every other field kept (including the old controller's resource).
    expect(done.delivery).toBe("311-20261129040735");
    expect(done.attempt).toBe(1);
    expect(done.headSha).toBe(minimal.headSha);
    expect(done.resource?.owner).toBe(foreignOwner);
    // 历史副本也更新（saveDeliveryState 同时另存）。 / The history copy is updated too (saveDeliveryState's side file).
    const history = JSON.parse(readFileSync(join(dir, ".sandcastle/logs/deliveries/311/311-20261129040735-1.json"), "utf8")) as DeliveryState;
    expect(history.phase).toBe("ended");
    expect(history.phaseResult).toBe("interrupted");

    const noResource = readDeliveryState(dir, "315")!;
    expect(noResource.phase).toBe("ended");
    expect(noResource.phaseResult).toBe("interrupted");
    expect(noResource.resource).toBeUndefined();

    const own = readDeliveryState(dir, "312")!;
    expect(own.phase).toBe("gate");
    expect(own.phaseResult).toBe("running");
    const inProgress = readDeliveryState(dir, "313")!;
    expect(inProgress.phase).toBe("gate");
    expect(inProgress.phaseResult).toBe("running");
    expect(statSync(endedFile).mtimeMs).toBe(0); // 没被重新写。 / Not rewritten.
    // 本地已取消的记录原样保留：phase 仍是 gate、phaseResult 仍是 cancelled。 / The locally cancelled record is kept
    // as is: phase still gate, phaseResult still cancelled.
    expect(readFileSync(cancelledFile, "utf8")).toBe(cancelledBefore);
    const cancelled = readDeliveryState(dir, "316")!;
    expect(cancelled.phase).toBe("gate");
    expect(cancelled.phaseResult).toBe("cancelled");
    // 目录不在时返回空数组，不抛。 / A missing directory gives an empty array, never a throw.
    expect(interruptForeignDeliveries(join(dir, "empty"), selfOwner, new Set())).toEqual([]);
  });

  it("controllerExitAt：取会话日志最大 mtime 当接管中断时刻，没有可靠时刻返回 null 不猜，90 秒内已有 interrupt 事件不重复写（#1200）", () => {
    // 纯函数，不需要盘上的记录；delivery 用 seed 同形（<议题号>-<UTC yyyymmddHHMMss>）。
    // / Pure function, no on-disk record needed; the delivery id keeps seed's shape (<issue>-<UTC yyyymmddHHMMss>).
    const issue = "321";
    const delivery = "321-20261129040735";
    const start = Date.UTC(2026, 11, 29, 4, 7, 35); // 交付开工（deliveryStartMs(delivery) 的解析结果）。 / The delivery's start (what deliveryStartMs(delivery) parses).
    const now = Date.UTC(2026, 11, 29, 8, 0, 0);
    const interrupt = (at: number, extra: Partial<FailureEvent> = {}): FailureEvent =>
      ({ at: new Date(at).toISOString(), issue, delivery, phase: "interrupt", class: "cancelled", reason: "interrupt signal", ...extra });

    // 正常：多条日志取最大 mtime，落在开工与现在之间 → 返回 M。 / Normal: the largest mtime across logs, between
    // the start and now → M.
    const m = Date.UTC(2026, 11, 29, 6, 30, 0);
    expect(controllerExitAt([start + 1, m, m - 1000], start, now, [], issue, delivery)).toBe(m);
    // 空日志（不存在或已被清理）、全是非有限数字 → null。 / No logs (missing or pruned away), or nothing finite → null.
    expect(controllerExitAt([], start, now, [], issue, delivery)).toBeNull();
    expect(controllerExitAt([Number.NaN, Number.POSITIVE_INFINITY], start, now, [], issue, delivery)).toBeNull();
    // mtime 早于交付开工（不是这次交付的存活时刻）、开工时刻取不出 → null。 / An mtime earlier than the delivery's
    // start (not this delivery's alive moment), or no parseable start → null.
    expect(controllerExitAt([start - 1], start, now, [], issue, delivery)).toBeNull();
    expect(controllerExitAt([m], null, now, [], issue, delivery)).toBeNull();
    // mtime 晚于当前时刻（时钟问题）→ null。 / An mtime in the future (clock skew) → null.
    expect(controllerExitAt([now + 1], start, now, [], issue, delivery)).toBeNull();
    // 去重边界：同一 issue + delivery 已有 interrupt / cancelled、at ≥ M − 90 秒（正常 SIGTERM 退出已记过）→ null；
    // 早 91 秒的不算、照常返回 M。 / Dedup boundary: an existing interrupt / cancelled for the same issue +
    // delivery with at ≥ M − 90s (a normal SIGTERM exit already recorded it) → null; one from 91s earlier doesn't
    // count and M comes back as usual.
    expect(controllerExitAt([m], start, now, [interrupt(m - 89_000)], issue, delivery)).toBeNull();
    expect(controllerExitAt([m], start, now, [interrupt(m - 90_000)], issue, delivery)).toBeNull();
    expect(controllerExitAt([m], start, now, [interrupt(m - 91_000)], issue, delivery)).toBe(m);
    // at 解析不出来的事件不参与去重、也不能让函数返回 M 以外的值。 / An event whose at doesn't parse stays out of
    // the dedup and never makes the function answer anything but M.
    expect(controllerExitAt([m], start, now, [interrupt(m, { at: "not-a-date" })], issue, delivery)).toBe(m);
    // 不同 issue / delivery、或 phase / class 不对的事件不去重。 / A different issue / delivery, or the wrong
    // phase / class, never dedups.
    expect(controllerExitAt([m], start, now, [interrupt(m, { delivery: "321-20261129040800" })], issue, delivery)).toBe(m);
    expect(controllerExitAt([m], start, now, [interrupt(m, { issue: "322" })], issue, delivery)).toBe(m);
    expect(controllerExitAt([m], start, now, [interrupt(m, { phase: "failed", class: "code" })], issue, delivery)).toBe(m);
    expect(controllerExitAt([m], start, now, [interrupt(m, { class: "transient" })], issue, delivery)).toBe(m);
  });

  it("saveDeliveryState 写不进只警告不抛（本地状态可丢），终恢复语言为中文", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // 把 deliveries 路径占成一个文件，mkdirSync 失败。 / Occupy the deliveries path with a file so mkdirSync fails.
    const blocker = join(dir, ".sandcastle/logs/deliveries");
    mkdirSync(dirname(blocker), { recursive: true });
    writeFileSync(blocker, "");
    expect(() => saveDeliveryState(dir, full(dir))).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("本地交付状态没写进");
  });

  it("英文文案：写不进时警告是英文（setTermLanguage(\"en\")）", () => {
    setTermLanguage("en", {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocker = join(dir, ".sandcastle/logs/deliveries");
    mkdirSync(dirname(blocker), { recursive: true });
    writeFileSync(blocker, "");
    saveDeliveryState(dir, full(dir));
    expect(String(warn.mock.calls[0]?.[0])).toContain("Couldn't write the local delivery state");
  });
});
