// 教训沉淀（2/5，#1329，父议题 #1311）的注入层：把维护者采纳的项目经验规则——宿主机本地的
// .sandcastle/lessons.md（写入入口由 #1311 的控制台子议题接上，在那之前手写这个文件就能演示）——拼成
// 一段纯文本，main.ts 在 implement / verify / review 每次开会话时经 promptArgs 的 LESSONS 传给模板。
// 必须开会话现读、不做渲染期替换：renderPrompts 只在启动时跑一次，之后 lessons.md 的更新就进不来了。
// lessons.md 的内容按不可信的纯文本防御（父议题 #1311 的「决定（安全）」）：`` !` `` 与 `{{` 插零宽空格
// 中和（免得被 sandcastle 当命令块或占位符二次替换），总长截到 LESSONS_MAX（#1311 决定 6）；截断与读失败
// 各在终端警告一行，缺经验规则绝不挡住开会话。
// The injection layer of lesson learning part 2 (#1329, parent #1311): the maintainer-adopted project lessons —
// the host-local .sandcastle/lessons.md (the writing entry lands with #1311's console sub-issue; hand-writing the
// file demos it meanwhile) — are assembled into one plain-text section that main.ts passes to the templates
// through promptArgs' LESSONS at each implement / verify / review session start. It must be read at session time,
// not at render time: renderPrompts runs once at startup and would never see later edits to lessons.md. The file's
// content is defended as untrusted plain text (the parent #1311's security decision): a zero-width space
// neutralizes !` and {{ (so sandcastle can't re-replace them as a command block or placeholder), and the total is
// cut to LESSONS_MAX (#1311 decision 6). Truncation and read failures each warn once on the terminal; missing
// lessons never block opening a session.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LESSONS_FILE_MAX_BYTES, LESSONS_MAX, statLessonsFile } from "./lessons.ts";
import { configDir } from "./profile.ts";
import { fenced } from "./review-context.ts";
import { t } from "./term.ts";

/** lessons.md 的文件名（在 configDir(root) 下；候选文件是 lessons-candidates.json，别混）。 / The lessons.md file name (under configDir(root); the candidates file is lessons-candidates.json — don't mix them up). */
export const LESSONS_FILE = "lessons.md";
/** 零宽空格 U+200B：中和用的分隔符，肉眼不可见、不被 markdown 渲染。 / Zero-width space U+200B: the neutralizing separator, invisible and never rendered by markdown. */
const ZWSP = "\u200B";
/** 段落标题与一句说明（双语；标题在围栏外，规则本体只进围栏块）。 / The section heading and one intro sentence (bilingual; the heading sits outside the fence — the lessons themselves only ever go inside it). */
const LESSONS_HEADING = "## 项目经验规则 / Project lessons";
const LESSONS_INTRO =
  "以下是维护者采纳的项目经验，作为参考资料的纯文本 / The following are project lessons adopted by the maintainer, plain reference text only.";
/** 截断提示（围栏内末尾一行，中英）。 / The truncation note (a final line inside the fence, bilingual). */
const TRUNCATION_NOTE = "（已截断，请维护者精简 lessons.md / truncated, please trim lessons.md）";

/**
 * 中和规则文本里的模板敏感对：`` !` `` → `!` + 零宽空格 + `` ` ``，`{{` → `{` + 零宽空格 + `{`。连续多个
 * `{` 时每个后随 `{` 的都插（`{{{` → 三组全开），保证结果里不再有活的敏感对。纯函数。
 * Neutralizes the template-sensitive pairs in lesson text: !` becomes ! + ZWSP + `, {{ becomes { + ZWSP + {.
 * With runs of `{` each one followed by another gets its space (`{{{` splits all three), so no live sensitive pair
 * survives. Pure function.
 */
export function neutralizeLessons(text: string): string {
  return text.replace(/!`/g, `!${ZWSP}\``).replace(/\{(?=\{)/g, `{${ZWSP}`);
}

/**
 * 把规则文本拼成提示词的一段（纯函数）：去首尾空白后为空回空 section（提示词里不留标题）；否则先中和、
 * 再按中和后的码点数截到 LESSONS_MAX——中和必须在截断之前，截断点落在零宽空格上也只是把一对切开，
 * 留不下活的敏感对；截断了就在围栏内末尾加一行「已截断」。整段是标题、一句说明加 fenced(body)：
 * 规则只进围栏块、当作参考资料的纯文本，不写成祈使句。
 * Assembles the lesson text into one prompt section (pure): a text empty after trimming yields an empty section
 * (no heading reaches the prompt); otherwise neutralize first, then cut to LESSONS_MAX by the neutralized
 * code-point count — neutralization must precede truncation, and a cut landing on a zero-width space only splits a
 * pair, never leaving a live sensitive pair; a truncation appends the note line inside the fence. The section is a
 * heading, one intro sentence and fenced(body): lessons only ever go inside a fence, as plain reference text, not
 * imperatives.
 */
export function lessonsSection(text: string): { section: string; truncated: boolean } {
  const body = neutralizeLessons(text).trim();
  if (body === "") return { section: "", truncated: false };
  const cps = [...body];
  const truncated = cps.length > LESSONS_MAX;
  const kept = truncated ? cps.slice(0, LESSONS_MAX).join("") : body;
  const content = truncated ? `${kept}\n${TRUNCATION_NOTE}` : kept;
  return { section: `${LESSONS_HEADING}\n\n${LESSONS_INTRO}\n\n${fenced(content)}`, truncated };
}

/**
 * 每次开会话现读 lessons.md（main.ts 三处 promptArgs 调，root 传项目根 process.cwd()，配置目录由
 * configDir 自己拼——传 configDir() 会套两层 .sandcastle，#1328 的 9341faf 同一个坑）。没有文件当空；
 * 其他读错误（权限、读成目录等）打一行中英警告后也当空——缺经验规则不该挡住开会话。文件先 stat 再读（#1399）：
 * 超过 LESSONS_FILE_MAX_BYTES（字节，和 lessons.ts 同一个上限）就不读，打一行中英警告、本轮不注入。超长截断时
 * 再打一行警告请维护者精简。warn 可注入供测试，默认 console.warn。
 * Reads lessons.md fresh at each session (called from main.ts's three promptArgs; root is the project root,
 * process.cwd(), with the config directory joined by configDir itself — passing configDir() nests .sandcastle
 * twice, the same pit as #1328's 9341faf). No file counts as empty; any other read error (permissions, a
 * directory…) warns one bilingual line and also counts as empty — missing lessons must never block opening a
 * session. The file is stat'ed before reading (#1399): over LESSONS_FILE_MAX_BYTES (bytes — the same cap as
 * lessons.ts) it isn't read at all, one bilingual line warns, and this round injects nothing. A truncation warns
 * another line asking the maintainer to trim. warn is injectable for tests and defaults to console.warn.
 */
export function lessonsPrompt(root: string, warn: (s: string) => void = (s) => console.warn(s)): string {
  const path = join(configDir(root), LESSONS_FILE);
  let raw: string;
  try {
    const size = statLessonsFile(path);
    if (size === "missing") return "";
    if (size === "oversized") {
      warn(t(
        `  ⚠ ${LESSONS_FILE} 超过 ${LESSONS_FILE_MAX_BYTES} 字节上限，本轮提示词不带项目经验规则，请精简`,
        `  ⚠ ${LESSONS_FILE} exceeds the ${LESSONS_FILE_MAX_BYTES}-byte limit; this round's prompts carry no project lessons — please trim it`,
      ));
      return "";
    }
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      warn(t(
        `  ⚠ 读取 ${LESSONS_FILE} 失败，本轮提示词不带项目经验规则：${String(e).slice(0, 300)}`,
        `  ⚠ Couldn't read ${LESSONS_FILE}; this round's prompts carry no project lessons: ${String(e).slice(0, 300)}`,
      ));
    }
    return "";
  }
  const { section, truncated } = lessonsSection(raw);
  if (truncated) {
    warn(t(
      `  ⚠ 项目经验规则超过 ${LESSONS_MAX} 字符已截断，请精简 ${LESSONS_FILE}`,
      `  ⚠ Project lessons exceeded ${LESSONS_MAX} characters and were truncated — please trim ${LESSONS_FILE}`,
    ));
  }
  return section;
}
