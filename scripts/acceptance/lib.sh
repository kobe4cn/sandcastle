# 整体验收脚本的公共函数（docs/internal/acceptance-plan.md）。详细输出只写到 $ACC_OUT/<场景>/，终端只打一行结论。
# Shared helpers for the acceptance scripts (docs/internal/acceptance-plan.md). Details go to $ACC_OUT/<scenario>/ only; the terminal gets one verdict line.
#
# 用法 / Usage: ACC_REPO=~/dev/sandcastle-acceptance ACC_VERSION=0.3.19 bash scripts/acceptance/<场景>.sh

ACC_REPO=${ACC_REPO:-$HOME/dev/sandcastle-acceptance}
ACC_VERSION=${ACC_VERSION:-0.3.19}
ACC_OUT=${ACC_OUT:-/tmp/acc}
ACC_ID=${ACC_ID:-$(basename "$0" .sh)}
D=$ACC_OUT/$ACC_ID
mkdir -p "$D"
LABELS=(--label ready-for-agent --label Sandcastle)

# 结论：一行进终端，一行进汇总表。 / Verdict: one line to the terminal, one to the summary table.
verdict() { # <✓|✗> <说明 / note>
  printf '%s\t%s\t%s\t%s\n' "$(date +%F' '%T)" "$ACC_ID" "$1" "$2" >> "$ACC_OUT/results.tsv"
  echo "$ACC_ID $1 $2"
}

# 新建议题，打印议题号。 / Creates a ticket, prints its number.
ticket() { # <标题 / title> <正文 / body> [额外 gh 参数 / extra gh args]
  local f; f=$(mktemp); printf '%s\n' "$2" > "$f"
  (cd "$ACC_REPO" && gh issue create --title "$1" "${LABELS[@]}" "${@:3}" --body-file "$f") | grep -o '[0-9]*$'
  rm -f "$f"
}

# 小议题正文：一个函数加单测。 / A small ticket body: one function plus unit tests.
small_body() { # <模块 / module> <签名说明 / spec> <验收 / acceptance> <测试文件 / test file>
  printf '## What to build\n\nAdd `src/ledger/%s.py` with %s\n\n## Acceptance criteria\n\n- [ ] %s\n- [ ] Unit tests in `tests/%s` cover the cases above and pass in the gate.\n\n## Blocked by\n\nNone.\n' "$1" "$2" "$3" "$4"
}

# pnpm dlx 跑 sandpipe 的命令；ACC_DLX_PKGS 给一起装的包（如 Daytona 的 @daytona/sdk）。 / The pnpm dlx command for sandpipe; ACC_DLX_PKGS adds packages installed alongside (e.g. @daytona/sdk for Daytona).
# 设了 SANDPIPE_BIN（本地构建的 dist/cli.js）就用它，验证未发版的修复。 / With SANDPIPE_BIN (a local build's dist/cli.js) set, use it to check unreleased fixes.
dlx() { # <版本 / version>
  [ -n "$SANDPIPE_BIN" ] && { echo node "$SANDPIPE_BIN"; return; }
  local a=() p; for p in $ACC_DLX_PKGS; do a+=(--package "$p"); done
  echo pnpm dlx --package "sandpipe@$1" "${a[@]}" sandpipe
}

# 后台起一次只处理指定议题的 run。 / Starts a run in the background limited to the given tickets.
start() { # <议题号,议题号 / numbers> [版本 / version]
  [ -n "$1" ] || { echo "start: no ticket numbers" >> "$D/run.log"; return 1; }
  (cd "$ACC_REPO" && SANDCASTLE_ONLY=$1 exec timeout 5400 $(dlx "${2:-$ACC_VERSION}") run) >> "$D/run.log" 2>&1 &
  echo $! > "$D/run.pid"
}

# 运行锁里的控制进程 PID。 / The controller PID from the run lock.
ctl() { python3 -c "import json;print(json.load(open('$ACC_REPO/.sandcastle/logs/run.lock'))['pid'])" 2>/dev/null; }

tree() { local p=$1 c; for c in $(pgrep -P "$p"); do tree "$c"; done; echo "$p"; }

# 等日志里出现某个模式。 / Waits for a pattern in the run log.
waitfor() { # <正则 / regex> [秒 / seconds]
  local lim=${2:-3600} i=0
  until grep -qE "$1" "$D/run.log" 2>/dev/null; do sleep 5; i=$((i + 5)); [ $i -ge "$lim" ] && return 1; done
  return 0
}

alive() { kill -0 "$(cat "$D/run.pid")" 2>/dev/null; }

# kill -9 控制进程（核对 cwd 是验收仓库）。 / kill -9 the controller (after checking its cwd is the acceptance repo).
kill_ctl() {
  local l; l=$(ctl)
  [ -n "$l" ] && lsof -a -p "$l" -d cwd -Fn 2>/dev/null | grep -q "^n$ACC_REPO$" && kill -9 "$l"
  for p in $(tree "$(cat "$D/run.pid")"); do kill -9 "$p" 2>/dev/null; done
  sleep 3
}

# 等这次 run 结束（idle 退出或超时），再兜底收掉进程。 / Waits for the run to end (idle exit or timeout), then reaps leftovers.
finish() { # [秒 / seconds]
  local lim=${1:-5400} i=0
  while alive && [ $i -lt "$lim" ]; do sleep 10; i=$((i + 10)); done
  alive && kill_ctl
  return 0
}

# 议题的结果：state、PR 数、合并的 PR 数、标签。 / A ticket's outcome: state, PR count, merged PR count, labels.
outcome() { # <议题号 / number>
  (cd "$ACC_REPO" &&
    s=$(gh issue view "$1" --json state,labels --jq '.state + " " + ([.labels[].name] | join(","))') &&
    p=$(gh pr list --state all --head "sandcastle/issue-$1" --json state --jq '[length, (map(select(.state=="MERGED")) | length)] | map(tostring) | join(" ")') &&
    echo "$s $p")
}

# 议题所在的沙箱容器：工作区（/home/agent/workspace）挂的是本议题 worktree 的那个。上游给每个 worktree 的 gitdir 都挂了锚点，不能按 gitdir 认。
# The ticket's sandbox: the one whose workspace (/home/agent/workspace) is this ticket's worktree. Upstream anchors every worktree's gitdir, so gitdirs can't identify it.
box() { # <议题号 / number>
  for c in $(podman ps --format '{{.Names}}' | grep '^sandcastle-'); do
    podman inspect "$c" --format '{{range .Mounts}}{{.Source}}={{.Destination}}{{"\n"}}{{end}}' | grep -qx "$ACC_REPO/.sandcastle/worktrees/sandcastle-issue-$1=/home/agent/workspace" && echo "$c"
  done
}
