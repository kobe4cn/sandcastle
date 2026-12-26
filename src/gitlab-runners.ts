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
