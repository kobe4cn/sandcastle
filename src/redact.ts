// 已知敏感值的统一脱敏（#236，S05a）：.sandcastle/.env 里有值的各项、agentApp 现签的 token、通知 webhook URL
// 在写到平台（forge 的 issue / PR 正文、标题、评论）、通知消息和异常出口（一行报错、本地错误日志）之前替换成 ***。
// 长的值先替换、少于 8 个字符的跳过（免得把 1、true 之类也换掉）；值里带 PEM 头（diff 扫描 private-key 命中的
// 头一行）时把整段 PEM 块（头到同类型 END，没有 END 到文本末尾）换成 ***——agent 引用钥体时体和 END 也要遮掉（#729）。
// 不承诺识别编码后的泄露（#208 的非目标），也不替代访问控制。配置的 redactOutput（默认 true）可以单独关掉——关掉后所有出口原样输出。
// One-place redaction of known secrets (#236, S05a): the values in .sandcastle/.env, the agentApp's freshly minted
// token and the notification webhook URL become *** before reaching the forge (issue / PR bodies, titles, comments),
// notification messages or the error exits (the one-line error, the local error log). Longer values are replaced first
// and values under 8 characters are skipped (so 1, true and the like stay); a value carrying a PEM header (the header
// line the diff scan's private-key matched) masks the whole PEM block (header through the same-type END, or to the end
// of the text with no END) — a quoted key body and END must be masked too (#729). Encoded leaks are out of scope (#208)
// and this is no substitute for access control. The config's redactOutput (true by default) turns it off wholesale.
import type { Forge } from "./forge.ts";
import type { Notifier } from "./notify.ts";

/** 替换敏感值用的占位符。 / The placeholder a secret is replaced with. */
const MASK = "***";
/** 短于它的值不替换：免得把 1、true 之类的短值也换掉；report-scan.ts 复用同一阈值。 / Values shorter than this stay, so 1, true and the like aren't replaced; report-scan.ts reuses the same threshold. */
export const MIN_SECRET_LEN = 8;
/**
 * PEM 私钥块的头一行（diff 扫描 private-key 规则匹配的形状，#729）：类型名（如 `RSA `、`EC `，可空）捕获成
 * 第 1 组，整段块遮盖拿它拼同类型 END 侧的正则。
 * The header line of a PEM private-key block (the shape the diff scan's private-key rule matches, #729): the type
 * name (e.g. `RSA `, `EC `, possibly empty) is captured as group 1; the whole-block masking uses it to build the
 * same-type END side of its regex.
 */
const PEM_HEADER = /-----BEGIN ([A-Z ]*)PRIVATE KEY-----/;

/**
 * 把文本里出现的敏感值替换成 ***：纯函数。值去重后按长度降序替换——短值是长值的前缀时先换长的，不留残段；
 * 少于 8 个字符的值跳过。值里带 PEM 头（diff 扫描 private-key 命中的头一行）时改遮整段块：文本里从这个头
 * 起到同类型 `-----END … PRIVATE KEY-----`（含该行）都换成 ***，没有 END 时遮到文本末尾——只遮头一行会留下
 * agent 引用的钥体；也只在传入值里有 PEM 头时才整块遮，不含 PEM 头的值照旧逐值替换。
 * Replaces the secrets occurring in the text with ***: a pure function. Values are deduped and replaced in descending
 * length order — when a shorter value is a prefix of a longer one the longer goes first, so no fragment is left; values
 * under 8 characters are skipped. A value carrying a PEM header (the header line the diff scan's private-key matched)
 * instead masks the whole block: everything from that header to the same-type `-----END … PRIVATE KEY-----` (the END
 * line included) becomes ***, or to the end of the text with no END — masking the header line alone would leave a key
 * body the agent quoted; and the block masking happens only when a passed-in value carries a PEM header, values without
 * one keep the plain per-value replacement.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  const ordered = [...new Set(secrets)].filter((s) => s.length >= MIN_SECRET_LEN).sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of ordered) {
    const pem = PEM_HEADER.exec(secret);
    if (pem) {
      // 头和类型名都只含大写字母、空格和连字符（PEM_HEADER 的字符集），直接拼进 RegExp 不用转义。
      // Header and type name contain only uppercase letters, spaces and hyphens (PEM_HEADER's charset), safe to splice
      // into a RegExp without escaping.
      const block = new RegExp(`${pem[0]}[\\s\\S]*?(?:-----END ${pem[1]}PRIVATE KEY-----|$)`, "g");
      out = out.replace(block, MASK);
    } else {
      out = out.replaceAll(secret, MASK);
    }
  }
  return out;
}

/** 运行期登记的敏感值：只增不删——agent-token 剩余不到 10 分钟就重签，旧值也可能出现在历史输出里。 / Secrets registered at runtime, grow-only: agent tokens are re-minted with under 10 minutes left, and an old one can still surface in historical output. */
const known = new Set<string>();
/** 脱敏开关（配置的 redactOutput，不配等于开）。 / The redaction switch (the config's redactOutput, on unless configured off). */
let enabled = true;

/** 登记一个敏感值；undefined 跳过，只增不删。 / Register one secret; undefined is skipped. Grow-only. */
export function registerSecret(value: string | undefined): void {
  if (value !== undefined) known.add(value);
}

/** 开 / 关脱敏（配置的 redactOutput）。 / Turn redaction on / off (the config's redactOutput). */
export function setRedaction(on: boolean): void {
  enabled = on;
}

/** 按运行期登记的值脱敏；开关关掉时原样返回。 / Redacts by the values registered at runtime; returns the text unchanged while switched off. */
export function redactKnown(text: string): string {
  return enabled ? redactSecrets(text, [...known]) : text;
}

/** 清空登记的值并把开关恢复成开：只给测试用。 / Empties the registered values and re-enables the switch: for tests only. */
export function resetSecretsForTest(): void {
  known.clear();
  enabled = true;
}

/**
 * 包一层 forge：九个写文字的方法（createIssue、createPr 的 title / body，editIssueBody、commentIssue、editPrBody、
 * commentPr、requestChangesAs 的 body，closeIssue 的 comment，commentIssueAs 的 body）先过 redact 再发出去，
 * 其余方法原样带过去。可选方法（tokenLogin、issueUrl、labelActor、prChecks、prMergeable、commentIssueAs、
 * requestChangesAs）靠「存在与否」做判断，所以不能用无条件 get 的 Proxy；commentIssueAs / requestChangesAs
 * 存在时才包上（token 原样传，不脱敏——它不是正文）；readonly 的 name / tokenEnv 靠展开保留。
 * githubForge 是闭包对象字面量，展开是安全的。
 * Wraps a forge: the nine text-writing methods (createIssue's and createPr's title / body, editIssueBody's,
 * commentIssue's, editPrBody's, commentPr's and requestChangesAs's body, closeIssue's comment, commentIssueAs's body)
 * pass through redact before being sent; every other method carries over as-is. The optional methods (tokenLogin,
 * issueUrl, labelActor, prChecks, prMergeable, commentIssueAs, requestChangesAs) are judged by their presence, so no
 * Proxy with an unconditional get; commentIssueAs / requestChangesAs are wrapped only when they exist (their token
 * passes through untouched — it isn't body text); the readonly name / tokenEnv survive via the spread. githubForge
 * is a closure object literal, so spreading it is safe.
 */
export function redactingForge(forge: Forge, redact: (s: string) => string): Forge {
  // 局部变量收窄可选方法，回调里也能保持「已确认存在」的类型，不用非空断言
  // A local keeps the optional method narrowed inside the callback, with no non-null assertion
  const as = forge.commentIssueAs;
  const rc = forge.requestChangesAs;
  return {
    ...forge,
    createIssue: (issue) => forge.createIssue({ ...issue, title: redact(issue.title), body: redact(issue.body) }),
    editIssueBody: (id, body) => forge.editIssueBody(id, redact(body)),
    commentIssue: (id, body) => forge.commentIssue(id, redact(body)),
    closeIssue: (id, comment) => forge.closeIssue(id, redact(comment)),
    createPr: (pr) => forge.createPr({ ...pr, title: redact(pr.title), body: redact(pr.body) }),
    editPrBody: (id, body, attachments) => forge.editPrBody(id, redact(body), attachments),
    commentPr: (id, body, attachments) => forge.commentPr(id, redact(body), attachments),
    ...(as ? { commentIssueAs: (id: string, body: string, token: string) => as.call(forge, id, redact(body), token) } : {}),
    ...(rc ? { requestChangesAs: (id: string, body: string, token: string) => rc.call(forge, id, redact(body), token) } : {}),
  };
}

/**
 * 包一层通知发送器：消息的 reason（可能带命令输出）和「需要你做」段 action 先过 redact 再发出去，event / issue / url
 * 原样保留；不带 action 的事件不多出 action 键（#668）。
 * Wraps a notifier: the message's reason (which may carry command output) and its "what you need to do" action section pass
 * through redact before being sent, while event / issue / url carry over as-is; an event without an action gains no action
 * key (#668).
 */
export function redactingNotifier(inner: Notifier, redact: (s: string) => string): Notifier {
  return (e) => inner(e.action ? { ...e, reason: redact(e.reason), action: redact(e.action) } : { ...e, reason: redact(e.reason) });
}
