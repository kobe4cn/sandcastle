# 第十二批：并发与规模（S1）。maxParallel 临时调到 4，一个控制进程同时处理 8 个议题：6 个互不相干，2 个都要建同一个文件（必冲突，
# 后合并的那个要 rebase、冲突交给 agent）。采样同时在跑的本仓库沙箱数和控制进程内存。
# 期望：8 个都只开一个 PR 且已合并；main 上冲突文件两个议题的内容都在；同时在跑的沙箱数到过 3–4、不超过 4；结束后没有残留沙箱。
# Batch 12: concurrency and scale (S1). maxParallel temporarily 4, one controller handles 8 tickets: 6 independent, 2 that both create the same file
# (a guaranteed conflict; the later one must rebase with the agent resolving it). Samples the repo's running sandboxes and the controller's memory.
# Expect: all 8 have exactly one merged PR; main has both conflicting tickets' content; running sandboxes reached 3–4 and never exceeded 4; no sandbox left afterwards.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
CFG=$ACC_REPO/.sandcastle/sandcastle.config.ts
grep -q "maxParallel: 2," "$CFG" || { echo "S1 配置里没有 maxParallel: 2，不改 / maxParallel: 2 not found, leaving config alone"; exit 1; }
sed -i '' 's/maxParallel: 2,/maxParallel: 4,/' "$CFG"
trap '(cd "$ACC_REPO" && git checkout -- .sandcastle/sandcastle.config.ts)' EXIT

# 冲突对：都新建 src/ledger/registry.py，各自往 NAMES 里放一个名字。 / Conflict pair: both create src/ledger/registry.py, each putting one name into NAMES.
reg_body() { # <名字 / name>
  printf '## What to build\n\nAcceptance drill (concurrency). Make `src/ledger/registry.py` define `NAMES: list[str]` that contains `"%s"`. If the file already exists on main, keep every existing entry and add `"%s"`.\n\nAdd `tests/test_registry_%s.py` with one test asserting `"%s" in NAMES`.\n\n## Acceptance criteria\n\n- [ ] `"%s" in NAMES` and the test passes in the gate.\n\n## Blocked by\n\nNone.\n\n## Implementation guide\n\n- **New / change**: `src/ledger/registry.py` (start with `from __future__ import annotations`), `tests/test_registry_%s.py` (`from ledger.registry import NAMES`, one test `-> None`). Style as `tests/test_report.py`.\n- **Decisions**: when resolving a conflict in `registry.py`, keep all names from both sides.\n- **Tests**: gate is `uv run mypy . && uv run ruff check . && uv run pytest`.\n' "$1" "$1" "$1" "$1" "$1" "$1"
}

nums=()
for k in 1 2 3 4 5 6; do nums+=("$(ticket "Acceptance S1 parallel $k" "$(drill_body "acc_s1_$k" '')")"); done
ra=$(ticket "Acceptance S1 registry alpha" "$(reg_body alpha)"); rb=$(ticket "Acceptance S1 registry beta" "$(reg_body beta)")
nums+=("$ra" "$rb")
all=$(IFS=,; echo "${nums[*]}")
t0=$(date +%s)
start "$all"

# 采样：本仓库沙箱数（工作区挂本仓库 worktree 的）、控制进程 RSS。 / Sampling: this repo's sandboxes (workspace is one of its worktrees), controller RSS.
ours() { for c in $(podman ps --format '{{.Names}}' | grep '^sandcastle-'); do podman inspect "$c" --format '{{range .Mounts}}{{.Source}}={{.Destination}}{{"\n"}}{{end}}' | grep -q "^$ACC_REPO/.sandcastle/worktrees/.*=/home/agent/workspace$" && echo "$c"; done; }
while alive; do
  n=$(ours | wc -l | tr -d ' '); p=$(ctl); r=$([ -n "$p" ] && ps -o rss= -p "$p" 2>/dev/null | tr -d ' ')
  echo "$(date +%T) boxes=$n rss_kb=${r:-?}" >> "$D/samples.txt"; sleep 15
done
finish
t1=$(date +%s); sleep 5; left=$(ours | wc -l | tr -d ' ')

ok=0; bad=
for n in "${nums[@]}"; do o=$(outcome "$n"); echo "#$n $o" >> "$D/outcomes.txt"; [[ $o == CLOSED*" 1 1" ]] && ok=$((ok + 1)) || bad="$bad #$n[$o]"; done
reg=$( (cd "$ACC_REPO" && gh api "repos/{owner}/{repo}/contents/src/ledger/registry.py" --jq .content | base64 -d) 2>/dev/null)
both=0; grep -q '"alpha"' <<< "$reg" && grep -q '"beta"' <<< "$reg" && both=1
peak=$(awk -F'boxes=' '{split($2,a," "); if (a[1]>m) m=a[1]} END {print m+0}' "$D/samples.txt")
rss=$(awk -F'rss_kb=' '$2 ~ /^[0-9]+$/ {if ($2>m) m=$2} END {printf "%d", m/1024}' "$D/samples.txt")
rebase=$(grep -cE "#($ra|$rb).*(rebase|冲突)" "$D/run.log")
mins=$(( (t1 - t0) / 60 ))
ACC_ID=S1; [ "$ok" = 8 ] && [ "$both" = 1 ] && [ "$peak" -ge 3 ] && [ "$peak" -le 4 ] && [ "$left" = 0 ] \
  && verdict ✓ "8 个议题 maxParallel 4 下 ${mins} 分钟全部合并（各 1 个 PR），同时在跑沙箱峰值 $peak，控制进程内存峰值 ${rss}MB；冲突对 #$ra/#$rb 两边内容都在 main（rebase/冲突日志 $rebase 行），无残留沙箱" \
  || verdict ✗ "ok=$ok both=$both peak=$peak left=$left rss=${rss}MB mins=$mins rebase=$rebase$bad"
