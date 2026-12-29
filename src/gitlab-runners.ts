// GitLab Runner 判定（#1124，#1115 第一片）：把 doctor 的 gitlabRunnerCheck 里「解析 glab api projects/:id/runners
// 的返回 + 判每台 Runner 可不可用」抽成共用纯函数（ADR 0018），doctor 和控制台「运行环境」页的 CI 块（#1125 的
// /api/infra/ci、#1126 的页面）共用同一份口径。判定照搬 doctor（#1099、#1102）：online = status 是 "online"；
// paused = paused === true 或 active === false（老版本 GitLab 只有 active，字段缺失按没暂停）；
// available = online && !paused。runner_type 映射成类型（project_type / group_type / instance_type），缺失或认不出
// 记 "unknown"；id 不是有限数字记 null——两者都不算失败（#1124 的 sandcastle:decided 评论：doctor 现有 ok 用例
// [ {"id":9,"status":"online"} ] 没有 runner_type 也得照常 ok）。畸形输入 fail-closed（#1098 同一写法）：不是
// JSON、不是数组、元素不是对象、status 不是字符串、paused / active 存在但不是布尔，一律 ok:false 带 kind 和
// reason；kind 让 doctor 能映射回原来的三条 warn 文案。reason 会显示在控制台（#1125），只写失败类别和 typeof 得
// 到的类型名，不拼 stdout 原文（里面可能有无关的项目内容）。description、token、tag_list 等其他字段一律不透出，
// 输出对象只含 id、type、online、paused、available 五个键。tag 过滤的写法在 src/runner-setup.ts 的
// findOnlineRunner（#1125 用，本模块不过滤——doctor 不按 sandpipe 标签筛，用户自己注册的 Runner 也算）。
// #1252 加两件：listRunnerPages 按 per_page=100 逐页读完 Runner 列表（默认只读第一页 20 条，Runner 多时
// doctor / 控制台 / runner setup 会误报「没有 Runner」），任一页失败、不是 JSON、不是数组或超过页数上限都整体
// 失败（读到一半不算读完，fail-closed）；parseRunnerItems 是 parseRunners 的数组入口，翻页拼好的数组直接进
// 同一份逐台判定。翻页失败的原因里，命令失败带 glab 报错的第一行（截断）——那是三处调用方今天都会显示的
// 诊断信息；解析失败只带类别和页码，不拼 stdout 原文（里面可能有无关的项目内容）。
// The GitLab runner verdict (#1124, first slice of #1115): extracted from doctor's gitlabRunnerCheck into a shared
// pure function (ADR 0018) so doctor and the console's "infra" page CI block (#1125's /api/infra/ci, #1126's page)
// judge with one set of rules. The rules mirror doctor's (#1099, #1102): online means status is "online"; paused
// means paused === true or active === false (older GitLab only has active; a missing field counts as unpaused);
// available = online && !paused. runner_type maps to a type (project_type / group_type / instance_type); a missing
// or unrecognized value becomes "unknown", and a non-finite id becomes null — neither is a failure (the
// sandcastle:decided comment on #1124: doctor's existing ok case [ {"id":9,"status":"online"} ], which has no
// runner_type, must stay ok). Malformed input fails closed (same shape as #1098): not JSON, not an array, an
// element that isn't an object, a non-string status, or a present but non-boolean paused / active returns ok:false
// with a kind and reason; kind lets doctor map back to its three existing warn texts. The reason shows up in the
// console (#1125), so it names only the failure category and the typeof name — never the raw stdout (which may
// carry unrelated project content). description, token, tag_list and every other field are dropped: the output
// object holds exactly id, type, online, paused, available. Tag filtering lives in src/runner-setup.ts's
// findOnlineRunner (#1125's business) — this module doesn't filter, since doctor doesn't screen by the sandpipe tag
// and a user-registered runner counts too.
// #1252 adds two things: listRunnerPages reads the runner list to the end page by page with per_page=100 (the
// default first page holds only 20 rows, so with many runners doctor / the console / runner setup all misreport
// "no runners"), and any failed page, non-JSON page, non-array page or a page-count overrun fails the whole call
// (a half-read never counts as done, fail-closed); parseRunnerItems is parseRunners's array entry so a paginated,
// concatenated array rides the same per-runner verdict. In a pagination failure's reason, a failed command
// carries the first line of glab's error (clipped) — diagnostic text all three callers already show today — while
// a parse failure names only the category and page number, never the raw stdout (which may carry unrelated
// project content).

import type { TryResult } from "./shell.ts";

export type GitlabRunner = {
  /** 平台的 runner id；不是有限数字时记 null（不算失败）。 / The runner's id from the platform; null when not a finite number (not a failure). */
  id: number | null;
  /** runner_type 映射出的类型；缺失或认不出记 unknown（不算失败）。 / Mapped from runner_type; "unknown" when missing or unrecognized (not a failure). */
  type: "project" | "group" | "instance" | "unknown";
  online: boolean;
  paused: boolean;
  available: boolean;
};

export type ParseRunnersResult =
  | { ok: true; runners: GitlabRunner[] }
  | { ok: false; kind: "json" | "array" | "shape"; reason: string };

/** listRunnerPages 的结果：读全了给原始元素数组（未判定），失败给原因。 / listRunnerPages's result: a full read hands back the raw elements (unjudged), a failure its reason. */
export type ListRunnerPagesResult = { ok: true; items: unknown[] } | { ok: false; reason: string };

/** 单页条数：GitLab 的 per_page 上限就是 100。 / Rows per page: GitLab's per_page cap is 100. */
const PAGE_SIZE = 100;
/** 页数上限（5000 台）：翻到头还没读完就整体失败，绝不当成读完——fail-closed 的关键。 / The page cap (5000 runners): hitting it fails the whole call instead of pretending the read is done — the crux of fail-closed. */
const MAX_PAGES = 50;

/**
 * 翻页失败的 reason 用的一行截断：取第一行、限 200 字符（照 shell.ts 超时消息的口径）。
 * One-line clip for pagination-failure reasons: first line, capped at 200 characters (shell.ts's timeout-message rule).
 */
const errorTail = (out: string) => {
  const line = out.trim().split("\n")[0] ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

/**
 * 按 per_page=100 逐页读完 glab 的 Runner 列表：一页不足 100 条才算读完；任一页命令失败、不是 JSON 或不是数组，
 * 以及翻到页数上限还没读完，都整体失败——读到一半绝不当成「没有 Runner」。参数以数组传给 glab，不拼 shell。
 * Reads glab's runner list to the end page by page with per_page=100: only a page under 100 rows ends the read;
 * a failed command, non-JSON page or non-array page, or running into the page cap with more to read, fails the
 * whole call — a half-read is never reported as "no runners". Args go to glab as an array, never a shell string.
 */
export function listRunnerPages(run: (cmd: string, args: string[]) => TryResult, query: string): ListRunnerPagesResult {
  // query 已带 ?（tag_list、type 过滤）时用 & 连接，否则用 ?。
  // A query carrying ? (tag_list, type filters) joins with &, otherwise with ?.
  const sep = query.includes("?") ? "&" : "?";
  const items: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = run("glab", ["api", `${query}${sep}per_page=${PAGE_SIZE}&page=${page}`]);
    if (!res.ok) return { ok: false, reason: `page ${page} of the runner list failed: ${errorTail(res.out)}` };
    let raw: unknown;
    try {
      raw = JSON.parse(res.out);
    } catch {
      return { ok: false, reason: `page ${page} of the runner list isn't JSON` };
    }
    if (!Array.isArray(raw)) return { ok: false, reason: `page ${page} of the runner list isn't an array` };
    items.push(...raw);
    if (raw.length < PAGE_SIZE) return { ok: true, items };
  }
  return { ok: false, reason: `the runner list exceeds ${MAX_PAGES} pages` };
}

/** runner_type → GitlabRunner["type"]；用 Map 防原型链键——runner_type 是平台返回的数据，普通对象查表会撞上 constructor / toString 这类键，查出来的是函数不是 unknown。 / runner_type → GitlabRunner["type"]; a Map to dodge prototype-chain keys — runner_type is platform data, and a plain-object table hits constructor / toString keys, handing back a function instead of "unknown". */
const TYPES = new Map<string, GitlabRunner["type"]>(
  Object.entries({
    project_type: "project",
    group_type: "group",
    instance_type: "instance",
  } satisfies Record<string, GitlabRunner["type"]>),
);

/**
 * 解析 glab api projects/:id/runners 的 stdout，给每台 Runner 一个 id / 类型 / 在线 / 暂停 / 可用的判定。
 * Parse the stdout of glab api projects/:id/runners into an id / type / online / paused / available verdict per runner.
 */
export function parseRunners(out: string): ParseRunnersResult {
  let raw: unknown;
  try {
    raw = JSON.parse(out);
  } catch {
    return { ok: false, kind: "json", reason: "glab's output isn't JSON" };
  }
  return parseRunnerItems(raw);
}

/**
 * 数组入口（#1252）：listRunnerPages 翻页拼好的原始元素直接进同一份逐台判定；不是数组照旧失败。
 * The array entry (#1252): raw elements concatenated by listRunnerPages ride the same per-runner verdict; a
 * non-array still fails.
 */
export function parseRunnerItems(raw: unknown): ParseRunnersResult {
  if (!Array.isArray(raw)) return { ok: false, kind: "array", reason: "the runner list isn't an array" };
  const runners: GitlabRunner[] = [];
  for (const item of raw) {
    // 元素不是对象、缺字符串 status，或 paused / active 存在却不是布尔值：形状不认识，整体失败
    // An element that isn't an object, lacks a string status, or carries a present but non-boolean paused / active:
    // unrecognized shape, the whole call fails
    if (typeof item !== "object" || item === null) return { ok: false, kind: "shape", reason: "a list element isn't an object" };
    const r = item as Record<string, unknown>;
    if (typeof r.status !== "string") return { ok: false, kind: "shape", reason: `a list element's status is ${typeof r.status}, not a string` };
    if (r.paused !== undefined && typeof r.paused !== "boolean")
      return { ok: false, kind: "shape", reason: `a list element's paused is ${typeof r.paused}, not a boolean` };
    if (r.active !== undefined && typeof r.active !== "boolean")
      return { ok: false, kind: "shape", reason: `a list element's active is ${typeof r.active}, not a boolean` };
    const online = r.status === "online";
    // 老版本 GitLab 只有 active：两个暂停字段缺一个按没暂停处理，available = 在线且没暂停
    // Older GitLab only has active: a missing paused / active counts as unpaused; available = online and unpaused
    const paused = r.paused === true || r.active === false;
    const type = typeof r.runner_type === "string" ? TYPES.get(r.runner_type) ?? "unknown" : "unknown";
    const id = typeof r.id === "number" && Number.isFinite(r.id) ? r.id : null;
    runners.push({ id, type, online, paused, available: online && !paused });
  }
  return { ok: true, runners };
}
