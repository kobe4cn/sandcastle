// 控制台写操作（控制台 4，#685，ADR 0018）：取消 / 重试 / 恢复 / 清除限额四个接口，判定和请求文件与 CLI 共用
// （ops.ts 的 requestCancel / requestRetryResume、limits-cmd.ts 的 clearLimitsResult），请求文件多带
// source: "console"，控制进程只看文件名消费、不受影响。写操作三道门（验收标准 2）：cookie 在 server.ts 已过、
// 这里查 Origin 等于自身地址、一次性 nonce（x-sandpipe-nonce 头，用过即作废、5 分钟过期）；任一不满足回 403
// 且不写任何文件——.sandcastle/logs/requests/ 只有三道门全过后的结果函数才会建。每次操作（含被拒的）往
// .sandcastle/logs/console-actions.jsonl 追加一行，target / message 过脱敏、截 200 字。
// The console's write actions (console 4, #685, ADR 0018): the four endpoints for cancel / retry / resume / limits
// clear share the CLI's decisions and request files (requestCancel / requestRetryResume in ops.ts, clearLimitsResult
// in limits-cmd.ts), with source: "console" added to the files — the control process consumes by file name only, so
// it is unaffected. Three gates for a write (acceptance 2): the cookie already checked in server.ts, then the Origin
// here must equal the console's own address, then a one-time nonce (the x-sandpipe-nonce header, dead after one use,
// expiring in 5 minutes); any failure answers 403 and writes nothing — .sandcastle/logs/requests/ is only ever
// created by the result functions past all three gates. Every action (rejected ones included) appends a line to
// .sandcastle/logs/console-actions.jsonl, the target and message redacted and capped at 200 chars.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { safeDelivery } from "../artifacts.ts";
import { clearLimitsResult } from "../limits-cmd.ts";
import { requestCancel, requestRetryResume } from "../ops.ts";
import { consoleRedactor } from "./redact.ts";
import { t } from "../term.ts";

/** 一次性 nonce 的有效期：发出来超过这么久就作废（用过即删与它无关）。 / The one-time nonce's time to live: issued longer ago than this, it is dead (one-time deletion is separate). */
export const NONCE_TTL_MS = 5 * 60_000;

/** 操作日志（JSONL，每行 {at, action, target, ok, message}）。 / The action log (JSONL, one {at, action, target, ok, message} per line). */
export const ACTION_LOG_FILE = ".sandcastle/logs/console-actions.jsonl";

/** 写操作的名字（日志的 action 字段；limits-clear 是 /api/limits/clear[/:profile]）。 / A write action's name (the log's action field; limits-clear is /api/limits/clear[/:profile]). */
export type ActionName = "cancel" | "retry" | "resume" | "limits-clear";

/** 截到 200 字（照 limit-wait.ts 等处的截法，不加省略号）。 / Cap at 200 chars (the slice used in limit-wait.ts and elsewhere, no ellipsis). */
const cut = (s: string): string => s.slice(0, 200);

/**
 * 一次性 nonce 表（#685）：issue 发一个（randomBytes 十六进制，记下发时刻），take 核销——用过即删（同一 nonce
 * 第二次必对不上），超过 5 分钟回 false；核销时顺手把其他过期项也清掉，表不会越积越大。now 可注入（测试验过期）。
 * The one-time nonce table (#685): issue mints one (randomBytes hex, recording the issue time), take redeems it —
 * deleted on use (the same nonce never matches twice) and false past 5 minutes; redeeming also sweeps other expired
 * entries so the table never grows unbounded. now is injectable (tests check expiry).
 */
export function createNonces(now: () => number = Date.now): { issue(): string; take(n: string): boolean } {
  const live = new Map<string, number>();
  return {
    issue(): string {
      const n = randomBytes(16).toString("hex");
      live.set(n, now());
      return n;
    },
    take(n: string): boolean {
      const issuedAt = live.get(n);
      if (issuedAt === undefined) return false;
      live.delete(n);
      const at = now();
      for (const [k, issued] of live) if (at - issued > NONCE_TTL_MS) live.delete(k);
      return at - issuedAt <= NONCE_TTL_MS;
    },
  };
}

/** createNonces 的返回类型（handleAction 的 deps 里带一张表）。 / createNonces' return type (handleAction's deps carry one table). */
export type Nonces = ReturnType<typeof createNonces>;

/**
 * /api 路由的解析（server.ts 和 handleAction 共用一份真相）：/api/nonce 是 GET 读；四个写操作各自认一条路径，
 * 交付 id / 档案名是路径的最后一段（原样字节，decode 在 handleAction 的参数校验里做）；limits/clear 不带档案是
 * 清全部（rawTarget undefined）。认不出的路径回 null（server 回 404）。
 * The /api route parse (one source of truth shared by server.ts and handleAction): /api/nonce is a GET read; each of
 * the four write actions names one path whose last segment is the delivery id / profile name (raw bytes, decoded in
 * handleAction's parameter check); limits/clear without a profile clears everything (rawTarget undefined). An
 * unrecognized path returns null (the server answers 404).
 */
export type ApiRoute = { kind: "nonce" } | { kind: "action"; action: ActionName; rawTarget?: string };

const KIND_BY_WORD: Record<string, ActionName | undefined> = { cancel: "cancel", retry: "retry", resume: "resume" };

export function matchApiRoute(pathname: string): ApiRoute | null {
  if (pathname === "/api/nonce") return { kind: "nonce" };
  const m = /^\/api\/(?:(cancel|retry|resume)\/([^/]+)|limits\/clear(?:\/([^/]+))?)$/.exec(pathname);
  if (m === null) return null;
  const action = KIND_BY_WORD[m[1] ?? ""];
  if (action !== undefined) return { kind: "action", action, rawTarget: m[2] ?? "" };
  return { kind: "action", action: "limits-clear", rawTarget: m[3] };
}

/** 一次写操作请求带进来的信息：路由段（server.ts 已按 matchApiRoute 认过）加 Origin / nonce 头（多值头不算带，fail-closed）。 / What one write-action request brings: the route segments (already matched via matchApiRoute in server.ts) plus the Origin / nonce headers (a multi-valued header counts as absent, fail-closed). */
export type ActionCall = { action: ActionName; rawTarget?: string; origin?: string; nonce?: string };

/** handleAction 的依赖：nonce 表和控制台自己的端口（Origin 要等于它的地址）。 / handleAction's deps: the nonce table and the console's own port (the Origin must equal its address). */
export type ActionDeps = { nonces: Nonces; port: number };

/** 接口的返回：HTTP 状态加 {ok, message}（中英文按终端语言）。 / The endpoint's answer: an HTTP status plus {ok, message} (in the terminal language). */
export type ActionResult = { status: number; body: { ok: boolean; message: string } };

/** decode 并校验一个路径段（交付 id 或档案名，同一套字符集）：decodeURIComponent 抛错、空串、字符集不对都算格式不对回 null。 / Decodes and validates one path segment (a delivery id or profile name, the same charset): a decodeURIComponent throw, an empty string or a bad charset are all bad format, returning null. */
const decodeSegment = (raw: string): string | null => {
  let s: string;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return null;
  }
  // 档案名和交付 id 都过 safeDelivery 同一款正则（^[A-Za-z0-9._-]+$，且不是 . / ..）。 / Profile names and delivery ids both go through safeDelivery's same regex (^[A-Za-z0-9._-]+$, not . / ..).
  return s !== "" && safeDelivery(s) ? s : null;
};

/**
 * 一次写操作（#685 验收标准 1、2）：校验顺序 Origin → nonce → 参数格式 → 结果函数。Origin 必须等于
 * `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（照 hostOk 的写法），缺失也算不等；nonce 过 deps.nonces
 * 的 take（一次性、5 分钟）；参数先 decodeURIComponent 再过 safeDelivery 同款正则，格式不对回 400。三道门全过才调
 * CLI 同款的结果函数写文件（cancel / retry / resume 带 source: "console"）。返回 {ok, message}，message 过脱敏、
 * 截 200 字，同一份进响应和操作日志（被拒的也记一行）。limits-clear 对没有生效中记录的档案不算错误——readLimits
 * 会丢掉过期条目，面板上点过期行的清除就落到这里，改写成提示（CLI 的文案与退出码不动）。
 * One write action (#685 acceptance 1, 2): the check order is Origin → nonce → parameter format → result function.
 * The Origin must equal `http://127.0.0.1:<port>` or `http://localhost:<port>` (following hostOk), a missing one
 * counts as unequal; the nonce goes through deps.nonces' take (one-time, 5 minutes); parameters are decodeURIComponent'd
 * then checked against safeDelivery's regex, 400 on bad format. Only past all three gates does the CLI's own result
 * function run and write (cancel / retry / resume with source: "console"). Returns {ok, message}, the message
 * redacted and capped at 200 chars, the same text going into the response and the action log (rejections logged
 * too). A limits-clear of a profile with no active record is not an error — readLimits drops expired entries, so
 * clicking clear on an expired row lands here and the message is rewritten as a note (the CLI's copy and exit code
 * stay untouched).
 */
export async function handleAction(root: string, call: ActionCall, deps: ActionDeps): Promise<ActionResult> {
  const redact = consoleRedactor(root);
  // 每次操作（含被拒的）记一行；target / message 过脱敏截 200，同一份进日志和响应。 / Every action (rejected ones
  // included) logs one line; the target and message are redacted and capped at 200, the same text in log and response.
  const finish = (status: number, target: string, ok: boolean, message: string): ActionResult => {
    const clean = cut(redact(message));
    appendActionLog(root, { at: new Date().toISOString(), action: call.action, target: cut(redact(target)), ok, message: clean });
    return { status, body: { ok, message: clean } };
  };
  if (call.origin !== `http://127.0.0.1:${deps.port}` && call.origin !== `http://localhost:${deps.port}`) {
    return finish(403, "", false, t("Origin 不是本控制台的地址，请求被拒。", "The Origin is not this console's address; the request was refused."));
  }
  if (call.nonce === undefined || !deps.nonces.take(call.nonce)) {
    return finish(403, "", false, t("一次性 nonce 缺失、无效或已用过，请求被拒。", "The one-time nonce is missing, invalid or already used; the request was refused."));
  }
  const target: string | null = call.action === "limits-clear" && call.rawTarget === undefined ? "all" : decodeSegment(call.rawTarget ?? "");
  if (target === null) {
    return finish(400, "", false, t("参数格式不对。", "Bad parameter format."));
  }
  let out: { ok: boolean; message: string };
  switch (call.action) {
    case "cancel":
      out = requestCancel(root, target, { source: "console" });
      break;
    case "retry":
      out = requestRetryResume("retry", root, target, { source: "console" });
      break;
    case "resume":
      out = requestRetryResume("resume", root, target, { source: "console" });
      break;
    case "limits-clear": {
      const r = clearLimitsResult(root, call.rawTarget === undefined ? undefined : target);
      // ok:false 只会落在「清单个、没生效中的记录」：对控制台不算错误，改写成可能已过期的提示。 / ok:false only
      // happens on "cleared one profile with no active record": not an error for the console, rewritten as the
      // possibly-expired note.
      out = r.ok ? r : { ok: true, message: t(`档案 ${target} 没有生效中的限额记录（可能已过期）。`, `Profile ${target} has no active limit record (it may have expired).`) };
      break;
    }
  }
  return finish(200, target, out.ok, out.message);
}

/**
 * 往 .sandcastle/logs/console-actions.jsonl 追加一行（#685 验收标准 3）：写前建目录（recursive），target 和
 * message 截 200 字并过 consoleRedactor(root)。被拒的请求也记——但这里只碰日志文件，.sandcastle/logs/requests/
 * 只有三道门全过后的结果函数才会建。写失败抛给调用方（handleAction 里接住回 500，不让服务崩）。
 * Appends one line to .sandcastle/logs/console-actions.jsonl (#685 acceptance 3): the directory is created first
 * (recursive), the target and message capped at 200 chars and put through consoleRedactor(root). Rejected requests
 * are logged too — but this only touches the log file; .sandcastle/logs/requests/ is only ever created by the result
 * functions past all three gates. A failed write throws to the caller (caught in handleAction for a 500, never
 * crashing the server).
 */
export function appendActionLog(root: string, entry: { at: string; action: string; target: string; ok: boolean; message: string }): void {
  const file = join(root, ACTION_LOG_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const redact = consoleRedactor(root);
  appendFileSync(file, `${JSON.stringify({ at: entry.at, action: entry.action, target: cut(redact(entry.target)), ok: entry.ok, message: cut(redact(entry.message)) })}\n`);
}
