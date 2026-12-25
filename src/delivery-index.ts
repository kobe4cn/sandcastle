// 产物索引（S11a，#286，父议题 #214 的决定 1A / 2A / 3A）：把同一个议题散在本地几处的数据按「议题 → 交付 → 尝试」
// 归并成一份只读索引，后面的 `sandpipe report` 只读它。数据全部来自既有文件——交付状态
// `.sandcastle/logs/deliveries/<议题>.json`、产物清单 `.sandcastle/artifacts/<议题>/<交付>/<尝试>/manifest.json`、
// 失败事件 `.sandcastle/logs/events.jsonl`、会话与门槛日志 `.sandcastle/logs/*.log`——只在传了镜像时补下载
// S3 上有、本地缺的产物目录（下载失败清掉新建的目录），不调 appendEvent，也不另建状态真相源（ADR 0009：本地状态
// 只记录；ADR 0005：产物只是证据，校验结论不参与判定）。
// 只读且容错：坏事件行跳过（readEvents）、非数字的议题 / 尝试目录忽略、越出 root 的 manifestPath 不跟，
// 读不回或对不上的一律按「没有」，不抛。
// The delivery index (S11a, #286, parent #214's decisions 1A / 2A / 3A): one read-only index merging, per
// "issue → delivery → attempt", the data a ticket has scattered across local files, for the later `sandpipe report`
// to read and nothing else. Everything comes from existing files — the delivery state
// `.sandcastle/logs/deliveries/<issue>.json`, the artifact manifests
// `.sandcastle/artifacts/<issue>/<delivery>/<attempt>/manifest.json`, the failure events
// `.sandcastle/logs/events.jsonl`, and the session / gate logs `.sandcastle/logs/*.log` — writing nothing beyond the
// mirror backfill (only when a mirror is passed: artifact directories S3 has and the local tree lacks are pulled back,
// and a failed download's freshly created directory is cleaned up), with no appendEvent call and no second source of
// truth (ADR 0009: local state is a record; ADR 0005: artifacts are evidence, their verification verdicts feed no
// decision). Read-only and tolerant: broken event lines are skipped
// (readEvents), non-numeric issue / attempt directories are ignored, a manifestPath escaping root is never followed,
// and anything unreadable or mismatching counts as "none", never a throw.
import { existsSync, readdirSync, rmSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { ArtifactMirror } from "./artifact-mirror.ts";
import { ARTIFACTS_DIR, byCodePoint, DIGITS, localArtifactStore, MANIFEST_NAME, safeDelivery, verifyManifest, type Manifest, type ManifestCheck } from "./artifacts.ts";
import { DELIVERIES_DIR, readDeliveryState, type DeliveryState } from "./delivery-state.ts";
import { deliveryAgeMs, EVENTS_FILE, type FailureEvent } from "./events.ts";
import { readEvents } from "./ops.ts";

/**
 * 会话日志与门槛日志的文件名里认议题号：日志名是「分支名（/ 等换成 -）＋ run 名」，run 名带议题号——
 * `implement-<议题>-<n>`、`review-<议题>-<轮>`、`revise-<议题>-<n>`、`re-review-<议题>-<kind>`、`fix-<议题>`，门槛是
 * `gate-<议题>-<时间戳>`（gate-progress.ts）。从 run 名那段取议题号，分支名部分不含这些前缀；errors.log 不属于
 * 任何议题，不进索引。
 * Pulling the issue out of a session / gate log's file name: the name is "branch (/ etc. turned into -) + run name",
 * and the run name carries the issue — `implement-<issue>-<n>`, `review-<issue>-<round>`, `revise-<issue>-<n>`,
 * `re-review-<issue>-<kind>`, `fix-<issue>`, plus the gate's `gate-<issue>-<timestamp>` (gate-progress.ts). The issue
 * comes from the run-name part, which the branch part never matches; errors.log belongs to no ticket and stays out.
 */
const LOG_ISSUE = /(?:^|-)(?:implement|re-review|revise|review|fix|gate)-(\d+)(?:-|$)/;

/** 一次尝试：产物目录、清单（读不回为 null）、verifyManifest 的结论、属于它的失败事件。 / One attempt: the artifact directory, its manifest (null when unreadable), verifyManifest's verdict, and its failure events. */
export type AttemptEntry = {
  attempt: number;
  /** 产物目录，相对 root、/ 分隔（report 好排版）。 / The artifact directory, relative to root, /-separated (easier for report to lay out). */
  dir: string;
  manifest: Manifest | null;
  check: ManifestCheck;
  events: FailureEvent[];
};

/** 一次交付：ageMs 从交付 ID 尾部时间戳推（推不出不带）。 / One delivery: ageMs derived from the delivery id's tail timestamp (absent when it doesn't parse). */
export type DeliveryEntry = {
  delivery: string;
  ageMs?: number;
  attempts: AttemptEntry[];
};

/** 一个议题：当前交付状态（只有最近一次交付，读不回为 null）、各次交付、议题级事件和日志。 / One ticket: the current delivery state (the latest delivery only, null when unreadable), its deliveries, ticket-level events and logs. */
export type IssueEntry = {
  issue: string;
  state: DeliveryState | null;
  deliveries: DeliveryEntry[];
  /** 缺 delivery 的事件（如模块顶层的策略阻断；实践中 delivery / attempt 一起来自状态读取，缺尝试号的同样落这里）。 / Events lacking a delivery (e.g. a module-top-level policy block; in practice delivery / attempt come from one state read, so an event without an attempt number lands here too). */
  events: FailureEvent[];
  /** 该议题的会话日志和门槛日志，相对 root、/ 分隔。 / The ticket's session and gate logs, relative to root, /-separated. */
  logs: string[];
};

/** 整份索引。事件一条只出现一次：挂在尝试上、议题级或 orphanEvents 三者之一。 / The whole index. Every event appears exactly once: on an attempt, at ticket level, or in orphanEvents. */
export type DeliveryIndex = {
  issues: IssueEntry[];
  /** 连议题号都没有（或议题号不是数字）的事件，如启动即被策略阻断。 / Events carrying no issue at all (or a non-numeric one), e.g. blocked at startup. */
  orphanEvents: FailureEvent[];
};

/** 列一层目录，读不了（目录不在等）返回空。 / List one directory level; unreadable (a missing directory etc.) gives an empty array. */
const listDir = (path: string): Dirent[] => {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
};

/**
 * 建产物索引（只读）：先枚举产物目录树（`<议题>/<交付>/<尝试>`，议题和尝试目录要纯数字），再合并
 * `deliveries/<议题>.json` 的当前状态（状态只记最近一次交付，旧交付从目录树和事件找回来；状态记的
 * manifestPath 落在 root 里且是产物布局的，也照它补出尝试，越出 root 的不跟），然后挂 events.jsonl 的事件
 * （readEvents，坏行已跳过），最后收该议题的会话 / 门槛日志。给 issue 时只看那一个议题（其他议题的事件和 orphanEvents
 * 都不进结果）；议题按数值序、交付按 ID、尝试按序号排。传镜像时先补下载 S3 上有、本地缺的尝试（不传 issue 会列
 * 整个桶、全部拉回来——下载回来的目录 mtime 是新的，prune 要再等 14 天才清；下载失败清掉新建的目录，该尝试按
 * 缺失算），随后照常枚举。
 * Build the delivery index (read-only): enumerate the artifact tree first (`<issue>/<delivery>/<attempt>`, issue and
 * attempt directories plain digits), then merge in the current state from `deliveries/<issue>.json` (it records only
 * the latest delivery, so old ones come back from the tree and the events; a manifestPath the state records also
 * yields its attempt when it sits inside root in the artifact layout, and is never followed outside), then attach the
 * events.jsonl events (readEvents, broken lines already skipped), and finally collect the ticket's session / gate
 * logs. With issue given only that ticket is read (other tickets' events and orphanEvents stay out); issues sort
 * numerically, deliveries by id, attempts by number. With a mirror, attempts S3 holds and the tree lacks are pulled
 * back first (without an issue the whole bucket is listed and everything comes back; a downloaded directory's mtime is
 * fresh, so prune waits another 14 days; a failed download cleans the directory it created and the attempt counts as
 * missing), then enumeration runs as usual.
 */
export function buildDeliveryIndex(root: string, issue?: string, mirror?: Pick<ArtifactMirror, "list" | "ensureLocal">): DeliveryIndex {
  const store = localArtifactStore(root);
  const issues = new Map<string, IssueEntry>();
  const issueOf = (id: string): IssueEntry => {
    let e = issues.get(id);
    if (e === undefined) issues.set(id, (e = { issue: id, state: null, deliveries: [], events: [], logs: [] }));
    return e;
  };
  const deliveriesOf = (entry: IssueEntry, delivery: string): DeliveryEntry => {
    let d = entry.deliveries.find((x) => x.delivery === delivery);
    if (d === undefined) entry.deliveries.push((d = { delivery, ageMs: deliveryAgeMs(delivery), attempts: [] }));
    return d;
  };
  const attemptOf = (entry: IssueEntry, delivery: string, attempt: number): AttemptEntry => {
    const d = deliveriesOf(entry, delivery);
    let a = d.attempts.find((x) => x.attempt === attempt);
    if (a === undefined) {
      // 清单读回 + 校验只在条目新建时做一次；读不了按缺失算（不抛，照 artifactChecks）。
      // The manifest is read back and verified once, as the entry is created; unreadable counts as missing (never a throw, as in artifactChecks).
      const abs = store.dir(entry.issue, delivery, attempt);
      let manifest: Manifest | null = null;
      let check: ManifestCheck = { ok: false, reason: "manifest missing or unreadable" };
      try {
        manifest = store.readManifest(abs);
        check = verifyManifest(abs, manifest);
      } catch {
        check = { ok: false, reason: "manifest unreadable" };
      }
      d.attempts.push((a = { attempt, dir: relative(root, abs).split(sep).join("/"), manifest, check, events: [] }));
    }
    return a;
  };

  // 0) S3 镜像补下载：镜像上列出、本地还没有的尝试先拉回来，步骤 1 扫树自然算上；下载失败清掉新建的目录，该尝试
  //    按缺失算，其余结果与不传镜像完全一致。key 的交付段来自桶，先过纯数字和安全段再拼路径。
  // 0) Mirror backfill: attempts the mirror lists and the tree lacks are pulled back first, and the tree scan in step 1
  //    picks them up naturally; a failed download cleans the directory it created and the attempt counts as missing,
  //    with every other result identical to building without a mirror. A key's delivery segment comes from the bucket,
  //    so digits and a safe segment are checked before any path is joined.
  if (mirror) {
    for (const item of mirror.list(issue)) {
      if (!DIGITS.test(item.issue) || !DIGITS.test(String(item.attempt)) || !safeDelivery(item.delivery)) continue;
      // 传了 issue 时其他议题的尝试不跟（正常镜像按前缀只给这个议题，这里是兜底）。 / With an issue given, another ticket's attempts are never followed (a proper mirror narrows by prefix; this is the fallback).
      if (issue !== undefined && item.issue !== issue) continue;
      const dir = join(root, ARTIFACTS_DIR, item.issue, item.delivery, String(item.attempt));
      // 本地已有清单的不动（省一次 aws）。 / One already holding a manifest locally is left alone (saves an aws run).
      if (existsSync(join(dir, MANIFEST_NAME))) continue;
      // 记下第一个还不存在的祖先目录：下载失败只删它，别的交付 / 尝试的已有目录不动。
      // Remember the first ancestor directory not there yet: a failed download removes only it, never existing directories of other deliveries / attempts.
      let created: string | null = null;
      for (const p of [join(root, ARTIFACTS_DIR, item.issue), join(root, ARTIFACTS_DIR, item.issue, item.delivery), dir]) {
        if (!existsSync(p)) {
          created = p;
          break;
        }
      }
      try {
        mirror.ensureLocal(dir);
      } catch {
        // 镜像实现自己出错（如产物树里混进同名文件挡住 mkdir）按缺失算，不让建索引抛。 / A mirror error of its own (say a same-named file in the tree blocking mkdir) counts as missing; index building never throws.
      }
      if (created !== null && !existsSync(join(dir, MANIFEST_NAME))) rmSync(created, { recursive: true, force: true });
    }
  }

  // 1) 产物目录树：以它为准枚举交付（状态文件每个议题只有一份）。 / The artifact tree: deliveries enumerate from it (there's one state file per ticket).
  const base = join(root, ARTIFACTS_DIR);
  for (const d of listDir(base)) {
    if (!d.isDirectory() || !DIGITS.test(d.name) || (issue !== undefined && d.name !== issue)) continue;
    const entry = issueOf(d.name);
    for (const dd of listDir(join(base, d.name))) {
      if (!dd.isDirectory()) continue;
      for (const ad of listDir(join(base, d.name, dd.name))) {
        if (ad.isDirectory() && DIGITS.test(ad.name)) attemptOf(entry, dd.name, Number(ad.name));
      }
    }
  }

  // 2) 当前交付状态：state 挂议题上，它的交付 / 尝试和清单引用也各就各位。 / The current delivery states: state goes on the ticket, and its delivery / attempt and manifest references fall into place too.
  for (const f of listDir(join(root, DELIVERIES_DIR))) {
    if (!f.isFile() || !f.name.endsWith(".json")) continue;
    const id = f.name.slice(0, -".json".length);
    if (!DIGITS.test(id) || (issue !== undefined && id !== issue)) continue;
    const s = readDeliveryState(root, id);
    if (s === null) continue;
    const entry = issueOf(s.issue);
    entry.state = s;
    // 交付 ID 不是安全路径段就不建尝试（会拼出 root 外的目录），state 照挂。 / An unsafe delivery id builds no attempt (it would join to a directory outside root); state still goes on the ticket.
    if (safeDelivery(s.delivery)) attemptOf(entry, s.delivery, s.attempt);
    for (const a of s.artifacts ?? []) {
      // manifestPath 是写盘时用 process.cwd() 拼的绝对路径：仓库挪过位置就越出 root，跟过去会读到别人的文件，忽略。
      // manifestPath is an absolute path joined with process.cwd() at write time: a moved repo leaves it outside root, following it would read someone else's files, so ignore it.
      const rel = relative(root, dirname(a.manifestPath));
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
      const segs = rel.split(sep);
      // 只认产物布局 …/<议题>/<交付>/<尝试>，且议题号要和状态对得上（对不上是其他议题的，树那边已经枚举过）。
      // Only the artifact layout …/<issue>/<delivery>/<attempt> counts, with the issue matching the state (a mismatch is another ticket's, already enumerated from the tree).
      if (segs.length !== 5 || segs.slice(0, 2).join("/") !== ARTIFACTS_DIR || segs[2] !== s.issue || !DIGITS.test(segs[4])) continue;
      attemptOf(entry, segs[3], Number(segs[4]));
    }
  }

  // 3) 失败事件：议题、交付、尝试都在的挂到尝试上；有议题没交付的挂议题级；连议题号都没有（或不是数字）的进 orphanEvents。
  // 3) Failure events: one with issue, delivery and attempt attaches to that attempt; with a ticket but no delivery it sits at ticket level; with no issue at all (or a non-numeric one) it goes to orphanEvents.
  const orphanEvents: FailureEvent[] = [];
  for (const e of readEvents(root)) {
    if (e.issue === undefined || !DIGITS.test(e.issue)) {
      if (issue === undefined) orphanEvents.push(e);
      continue;
    }
    if (issue !== undefined && e.issue !== issue) continue;
    const entry = issueOf(e.issue);
    // 交付 ID 不是安全路径段的事件不建尝试，留在议题级。 / An event whose delivery id is not a safe path segment builds no attempt and stays at ticket level.
    if (typeof e.delivery === "string" && safeDelivery(e.delivery) && typeof e.attempt === "number" && Number.isInteger(e.attempt)) attemptOf(entry, e.delivery, e.attempt).events.push(e);
    else entry.events.push(e);
  }

  // 4) 会话与门槛日志：按文件名里的议题号归议题，相对 root 存。 / Session and gate logs: filed by the issue in their names, stored relative to root.
  const logsDir = dirname(join(root, EVENTS_FILE));
  for (const f of listDir(logsDir)) {
    if (!f.isFile() || !f.name.endsWith(".log")) continue;
    const m = LOG_ISSUE.exec(f.name);
    if (m === null || (issue !== undefined && m[1] !== issue)) continue;
    issueOf(m[1]).logs.push(relative(root, join(logsDir, f.name)).split(sep).join("/"));
  }

  // 排序稳定成阅读序：议题按数值（都是纯数字）、交付按 ID（尾部时间戳同议题内即时间序）、尝试按序号、日志按文件名。
  // Sorted into reading order: issues numerically (all plain digits), deliveries by id (the tail timestamp is chronological within a ticket), attempts by number, logs by file name.
  const out: DeliveryIndex = {
    issues: [...issues.values()].sort((a, b) => Number(a.issue) - Number(b.issue) || byCodePoint(a.issue, b.issue)),
    orphanEvents,
  };
  for (const entry of out.issues) {
    entry.logs.sort(byCodePoint);
    entry.deliveries.sort((a, b) => byCodePoint(a.delivery, b.delivery));
    for (const d of entry.deliveries) d.attempts.sort((a, b) => a.attempt - b.attempt);
  }
  return out;
}
