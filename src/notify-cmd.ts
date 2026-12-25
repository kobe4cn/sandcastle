// `sandpipe notify --test`（#1044）：对配置的每个通知目标各发一条 test 通知、逐目标报告结果，doctor --notify-test
// 也走同一份 sendTestToTargets。只读配置和 .sandcastle/.env，不加载 main.ts（cli.ts 动态 import）；级别过滤只在
// 多目标发送器（notify-targets.ts）里做，test 事件不受 minLevel 限制（ADR 0020），所以这里逐目标直接调 createNotifier。
// URL 和飞书签名密钥是凭据：只从变量取值，不回显——detail 由 redactingNotifier 过 redactKnown，再对本目标的
// url / secret 各 replaceAll 成 ***（doctor / notify 进程没 registerSecret 过这些值，redactSecrets 又跳过不足
// 8 字符的值，都得手动兜底）。
// `sandpipe notify --test` (#1044): sends one test notification to each configured target and reports per target;
// doctor --notify-test shares the same sendTestToTargets. It reads only the config and .sandcastle/.env, never loading
// main.ts (dynamically imported by cli.ts); level filtering lives in the multi-target sender (notify-targets.ts) and
// test events escape minLevel anyway (ADR 0020), so this module calls createNotifier directly per target.
// Target URLs and Feishu signing secrets are credentials: read from variables only, never echoed — detail passes
// through redactingNotifier's redactKnown and then replaces this target's url / secret with *** (the doctor / notify
// process never registerSecret'd these values, and redactSecrets skips values under 8 characters, so a manual pass is
// the only dependable one).

import { createNotifier, readNotifyUrl } from "./notify.ts";
import { messages, type Language } from "./i18n.ts";
import type { ResolvedNotifyTarget } from "./notify-targets.ts";
import { errText } from "./preflight.ts";
import { redactKnown, redactingNotifier } from "./redact.ts";
import { setTermLanguage, t, termLanguage } from "./term.ts";

/** 一个目标的测试结果：detail 里没有该目标的 url 和密钥值。 / One target's test result: detail carries neither the target's url nor its secret. */
export interface TestTargetResult {
  target: ResolvedNotifyTarget;
  ok: boolean;
  detail: string;
}

/**
 * 逐目标发一条 `{ event: "test", reason }`（#1044）：URL 没值的目标直接报「未配置」、不发（createNotifier 遇空 url
 * 返回空操作，不能算成功）；声明了 secretEnv 却没值同样不发（fail-closed，只报变量名）；其余目标按 2xx 判 ok，
 * 每个 target 恰好收到一次请求。不发多目标发送器（createMultiNotifier），因为它不返回每个目标的结果。
 * Sends one `{ event: "test", reason }` per target (#1044): a target with no URL reports "not configured" and sends
 * nothing (createNotifier turns an empty url into a no-op, which mustn't count as success); a declared secretEnv with
 * no value also sends nothing (fail-closed, the variable name only); every other target judges ok by 2xx, and each
 * target receives exactly one request. The multi-target sender (createMultiNotifier) is not used — it doesn't return
 * per-target results.
 */
export async function sendTestToTargets(deps: {
  targets: readonly ResolvedNotifyTarget[];
  /** 目标的 env / secretEnv 取值来源（.sandcastle/.env 加宿主机同名变量）。 / Where a target's env / secretEnv resolve (.sandcastle/.env plus the host's same-named variables). */
  vars: Record<string, string | undefined>;
  language: Language;
  fetcher: typeof fetch;
  reason: string;
}): Promise<TestTargetResult[]> {
  const say = (zh: string, en: string) => (deps.language === "en" ? en : zh);
  const out: TestTargetResult[] = [];
  for (const target of deps.targets) {
    const url = deps.vars[target.env] || undefined;
    const secret = target.secretEnv ? deps.vars[target.secretEnv] || undefined : undefined;
    // detail 兜底抹掉该目标的 url 和密钥（错误消息可能把两者都带出来）。
    // detail scrubs this target's url and secret as a backstop (an error message may carry either).
    const scrub = (text: string) => {
      let wiped = text;
      if (url) wiped = wiped.replaceAll(url, "***");
      if (secret) wiped = wiped.replaceAll(secret, "***");
      return wiped;
    };
    if (!url) {
      out.push({ target, ok: false, detail: say("未配置，不发通知", "not configured, no notifications") });
      continue;
    }
    if (target.secretEnv && !secret) {
      out.push({ target, ok: false, detail: say(`密钥变量 ${target.secretEnv} 没设值`, `secret variable ${target.secretEnv} has no value`) });
      continue;
    }
    // notifier 从不 reject、不返回状态码，包一层 fetcher 记下响应或错误，发完自己判 2xx；这条不重试（retry: false）：
    // 交互命令要马上出结论，不多等 5 秒。
    // The notifier never rejects and returns no status, so wrap the fetcher to record the response or the error and
    // judge 2xx afterwards. This one doesn't retry (retry: false): an interactive command should conclude right away,
    // not wait another 5 s.
    const outcome: { status?: number; error?: unknown } = {};
    const fetcher: typeof fetch = async (input, init) => {
      try {
        const res = await deps.fetcher(input, init);
        outcome.status = res.status;
        return res;
      } catch (e) {
        outcome.error = e;
        throw e;
      }
    };
    await redactingNotifier(
      createNotifier({ url, secret, format: target.format, language: deps.language, fetcher, warn: () => {}, retry: false }),
      redactKnown,
    )({ event: "test", reason: deps.reason });
    if (outcome.status !== undefined && outcome.status >= 200 && outcome.status < 300)
      out.push({ target, ok: true, detail: scrub(say(`测试消息发到了（HTTP ${outcome.status}）`, `test message delivered (HTTP ${outcome.status})`)) });
    else if (outcome.status !== undefined)
      out.push({ target, ok: false, detail: scrub(say(`测试消息没发出去（HTTP ${outcome.status}）`, `test message wasn't delivered (HTTP ${outcome.status})`)) });
    else out.push({ target, ok: false, detail: scrub(errText(outcome.error)) });
  }
  return out;
}

/**
 * `sandpipe notify --test`（#1044）：只认 --test，否则打印用法、退出码 1。直接动态 import loadProject（不用
 * ops.ts 的 loadProjectSoft：它吞异常，配置读不出来的话 fail-open），失败打印错误、退出码 1；然后逐目标发测试
 * 通知、逐行打结果，有失败退出码 1。
 * `sandpipe notify --test` (#1044): accepts only --test, printing usage and exiting 1 otherwise. It dynamically imports
 * loadProject directly (not ops.ts's loadProjectSoft: it swallows exceptions, which would fail open when the config is
 * unreadable) and prints the error and exits 1 on failure; then it sends one test notification per target, prints one
 * line per result, and exits 1 when any failed.
 */
export async function notify(argv: string[]): Promise<void> {
  if (argv[0] !== "--test") {
    console.error(t("用法：sandpipe notify --test（对配置的每个通知目标各发一条测试消息）", "Usage: sandpipe notify --test (sends one test notification to each configured target)"));
    process.exit(1);
  }
  let targets, language, reason;
  try {
    const project = await (await import("./profile.ts")).loadProject();
    setTermLanguage(project.language);
    targets = project.notify.targets;
    language = termLanguage();
    reason = messages(project.language).notifyTest;
  } catch (e) {
    console.error(`✗ ${errText(e)}`);
    process.exit(1);
  }
  // 取值口径照 readNotifyUrl（.env 里的非空值优先，文件里为空取宿主机同名变量；没有 .env 文件视为未配置，和正式
  // 运行一致）——所以逐目标各调一次 readNotifyUrl，不展开整个环境（那会让宿主机变量在没 .env 文件时也生效）。
  // The resolution follows readNotifyUrl (a non-empty value in .sandcastle/.env wins, an empty one falls back to the
  // host's same-named variable, and no .env file counts as unconfigured, matching the real run) — so each target's keys
  // go through readNotifyUrl instead of spreading the whole environment (which would let host variables through even
  // without a .env file).
  const vars: Record<string, string | undefined> = {};
  for (const target of targets) {
    vars[target.env] = readNotifyUrl(target.env);
    if (target.secretEnv) vars[target.secretEnv] = readNotifyUrl(target.secretEnv);
  }
  const results = await sendTestToTargets({ targets, vars, language, fetcher: fetch, reason });
  for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.target.format} ${r.target.env}${t("：", ": ")}${r.detail}`);
  if (results.some((r) => !r.ok)) process.exit(1);
}
