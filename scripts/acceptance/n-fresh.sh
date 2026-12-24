# N 组（#371）：新用户、新项目从零安装到第一个议题合并。Mac 与 Linux 都能跑（Linux 上用一个新系统用户执行）。
# 独立 npm 前缀和缓存（不碰全局安装），新建私有仓库，只走文档里的步骤：npm i -g → onboard → fill-project-docs →
# doctor --fix → baseline → 写议题 → prep-ticket → run（autoMerge 关，PR 由人合并）。每步计时写进 $W/times。
# N group (#371): a new user and a new project, from install to the first merged ticket. Runs on Mac and Linux (on Linux as a fresh system user).
# Its own npm prefix and cache (global install untouched), a new private repo, only documented steps: npm i -g → onboard → fill-project-docs →
# doctor --fix → baseline → ticket → prep-ticket → run (autoMerge off; a human merges the PR). Each step's time goes to $W/times.
#
# 用法 / Usage: STACK=node|python REPO=<owner/name> AGENT_LOGIN=<机器人账号 / bot login> \
#   CLAUDE_CODE_OAUTH_TOKEN=… BOT_GH_TOKEN=… bash n-fresh.sh
# 机器人账号要先是 REPO 的协作者（push）。跑完后人工审并合并 PR，再删仓库。
# The bot account must already be a collaborator (push) on REPO. Afterwards a human reviews and merges the PR, then deletes the repo.
set -euo pipefail
: "${STACK:?node 或 python}" "${REPO:?owner/name}" "${AGENT_LOGIN:?}" "${CLAUDE_CODE_OAUTH_TOKEN:?}" "${BOT_GH_TOKEN:?}"
W=${W:-/tmp/n-fresh-$STACK}; R=$W/repo
rm -rf "$W"; mkdir -p "$W"
export NPM_CONFIG_PREFIX=$W/npm-global NPM_CONFIG_CACHE=$W/npm-cache PATH=$W/npm-global/bin:$PATH
step() { local name=$1; shift; local s; s=$(date +%s); "$@" > "$W/$name.log" 2>&1; local rc=$?; echo "$name rc=$rc $(( $(date +%s) - s ))s" | tee -a "$W/times"; return $rc; }

# 1. 空项目 / Empty project
mkdir -p "$R" && cd "$R" && git init -q -b main
if [ "$STACK" = node ]; then
  mkdir -p src test
  printf '{\n  "name": "n-fresh-node",\n  "private": true,\n  "type": "module",\n  "scripts": { "typecheck": "tsc --noEmit", "test": "vitest run" },\n  "devDependencies": { "typescript": "^5.6.0", "vitest": "^2.1.0" }\n}\n' > package.json
  printf '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true, "skipLibCheck": true }, "include": ["src", "test"] }\n' > tsconfig.json
  printf '/** Converts Celsius to Fahrenheit. */\nexport function celsiusToFahrenheit(c: number): number {\n  return (c * 9) / 5 + 32;\n}\n' > src/temperature.ts
  printf 'import { expect, it } from "vitest";\nimport { celsiusToFahrenheit } from "../src/temperature";\n\nit("converts freezing point", () => expect(celsiusToFahrenheit(0)).toBe(32));\n' > test/temperature.test.ts
  printf 'node_modules/\n' > .gitignore
  printf '# n-fresh-node\n\nA tiny unit conversion library.\n\n## Develop\n\n```\nnpm install\nnpm run typecheck\nnpm test\n```\n' > README.md
  npm install --silent >/dev/null 2>&1
  TITLE="Add Kelvin conversions"
  BODY='## What to build\n\nAdd `celsiusToKelvin` and `kelvinToCelsius` to `src/temperature.ts`.\n\n## Acceptance criteria\n\n- [ ] `celsiusToKelvin(0)` is 273.15 and `kelvinToCelsius(273.15)` is 0\n- [ ] Both throw `RangeError` for NaN and for temperatures below absolute zero\n- [ ] Unit tests cover the cases above\n\n## Blocked by\n\nNone\n'
  ANSWERS='1. Scope: temperature conversions only (Celsius, Fahrenheit, Kelvin). Invalid input: throw RangeError for NaN and for temperatures below absolute zero.
2. Not published; internal only. Renaming exported functions is fine but must be mentioned in the PR description.
3. Use toBeCloseTo for any non-integer result; toBe only for exact integers.
4. Add src/index.ts barrel once a second module exists; re-export everything public from it.'
else
  mkdir -p src/textstats tests
  printf '[project]\nname = "textstats"\nversion = "0.1.0"\nrequires-python = ">=3.10"\n\n[project.optional-dependencies]\ndev = ["pytest>=8"]\n\n[tool.pytest.ini_options]\npythonpath = ["src"]\n' > pyproject.toml
  : > src/textstats/__init__.py
  printf '"""Word statistics for plain text."""\n\n\ndef word_count(text: str) -> int:\n    """Returns the number of whitespace-separated words."""\n    return len(text.split())\n' > src/textstats/words.py
  printf 'from textstats.words import word_count\n\n\ndef test_word_count_basic() -> None:\n    assert word_count("hello big world") == 3\n' > tests/test_words.py
  printf '__pycache__/\n.venv/\n.pytest_cache/\n' > .gitignore
  printf '# textstats\n\nSmall text statistics helpers.\n\n## Develop\n\n```\npython3 -m venv .venv && . .venv/bin/activate\npip install -e ".[dev]"\npytest\n```\n' > README.md
  TITLE="Add unique word count"
  BODY='## What to build\n\nAdd `unique_words(text)` to `src/textstats/words.py`: the number of distinct words, case-insensitive, using the same word definition as `word_count`.\n\n## Acceptance criteria\n\n- [ ] `unique_words("The cat and the hat")` is 4 and `unique_words("")` is 0\n- [ ] Raises `TypeError` for non-str input\n- [ ] Unit tests cover the cases above\n\n## Blocked by\n\nNone\n'
  ANSWERS='1. A word is a maximal run of non-whitespace characters (str.split()); punctuation stays attached; Unicode whitespace counts as a separator.
2. Yes: re-export every public helper from textstats/__init__.py.
3. Changing behaviour of existing public functions or adding any runtime dependency must stop and ask a human.
4. Not now: the gate is pytest only.'
fi
git add -A && git commit -qm "Initial commit"
gh repo create "$REPO" --private --source . --push >/dev/null

# 2. 安装与接入 / Install and onboard
step install npm i -g sandpipe
sandpipe --version | tee -a "$W/times"
step onboard sandpipe onboard < /dev/null
step fill claude -p --permission-mode acceptEdits "/fill-project-docs
Answers, use them for each question in order without asking me again:
$ANSWERS"
# 凭据照 .env.example 填进 .env（不打印） / Credentials go into .env following .env.example (never printed)
python3 - "$CLAUDE_CODE_OAUTH_TOKEN" "$BOT_GH_TOKEN" <<'EOF'
import sys
s = open(".sandcastle/.env.example").read()
s = s.replace("CLAUDE_CODE_OAUTH_TOKEN=\n", "CLAUDE_CODE_OAUTH_TOKEN=" + sys.argv[1] + "\n", 1).replace("GH_TOKEN=\n", "GH_TOKEN=" + sys.argv[2] + "\n", 1)
open(".sandcastle/.env", "w").write(s)
EOF
chmod 600 .sandcastle/.env; git check-ignore -q .sandcastle/.env || { echo ".env 没被忽略 / .env not ignored"; exit 1; }
python3 - "$AGENT_LOGIN" <<'EOF'
import sys
p = ".sandcastle/sandcastle.config.ts"; s = open(p).read()
if "agentLogin" not in s:
    s = s.replace("defineProject({\n", 'defineProject({\n  agentLogin: "%s",\n' % sys.argv[1], 1)
open(p, "w").write(s)
EOF
git add -A && git commit -qm "Onboard sandpipe" && git push -q
step doctor sandpipe doctor --fix || true
step doctor2 sandpipe doctor
step baseline sandpipe baseline

# 3. 第一个议题 / First ticket
n=$(gh issue create --title "$TITLE" --body "$(printf "$BODY")" --label Sandcastle | grep -o '[0-9]*$')
step prep claude -p --permission-mode acceptEdits --allowedTools "Read" "Grep" "Glob" "Agent" "Bash(gh:*)" "Bash(grep:*)" "Bash(git log:*)" "Write" -- "/prep-ticket $n"
gh issue view "$n" --json body --jq .body | grep -q "Implementation guide" || { echo "prep 没写实现指引 / prep wrote no guide"; exit 1; }
gh issue edit "$n" --add-label ready-for-agent >/dev/null
git pull -q
SANDCASTLE_ONLY=$n step run timeout 3600 sandpipe run
gh pr list --repo "$REPO" --state open --json number,title | tee -a "$W/times"
echo "结束：审 PR 并合并，议题应自动关闭；之后删仓库 $REPO。 / Done: review and merge the PR; the ticket should close; then delete $REPO."
