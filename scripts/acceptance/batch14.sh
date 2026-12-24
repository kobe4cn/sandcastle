# 第十四批：多人分议题（#370、#407）。两台机器：本机 Mac 和一台远端 Linux（AWS），各跑一个控制进程，对同一个验收仓库。
# M1 范围不重叠各做各的；M2 范围重叠只开一个 PR，另一边日志写「已被 X 认领」；M3 kill -9 持有认领的进程，过期后另一边接手；
# M4 main 被弄坏时两边加起来只开一个 main-broken 议题。
# Batch 14: multi-controller scoping (#370, #407). Two machines, the local Mac and a remote Linux box (AWS), each runs a controller on the same acceptance repo.
# M1 disjoint scopes each do their own; M2 overlapping scopes open one PR and the other logs "claimed by X"; M3 kill -9 the claim holder, the other takes over after expiry;
# M4 a broken main opens exactly one main-broken ticket across both.
#
# 用法 / Usage: ACC_REMOTE=ubuntu@<ip> ACC_REMOTE_KEY=~/.ssh/<key>.pem SANDPIPE_BIN=<本地构建/local build>/dist/cli.js bash batch14.sh [M1 M2 M3 M4]
# 远端要求 / Remote needs: ~/sandcastle-acceptance 克隆好、.sandcastle/.env 就位、全局装了同一版本的 sandpipe。 / cloned, .env in place, same sandpipe installed globally.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
: "${ACC_REMOTE:?ACC_REMOTE=user@host}" "${ACC_REMOTE_KEY:?ACC_REMOTE_KEY=path}"
R() { ssh -o ConnectTimeout=15 -i "$ACC_REMOTE_KEY" "$ACC_REMOTE" "$@"; }
RREPO='~/sandcastle-acceptance'
CFG=$ACC_REPO/.sandcastle/sandcastle.config.ts
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
mb() { (cd "$ACC_REPO" && gh issue list --state open --label sandcastle:main-broken --json number --jq length); }
label() { (cd "$ACC_REPO" && gh label create "$1" --color 888888 --force >/dev/null 2>&1); }

# 两边都临时放宽空转上限、缩短单个议题时长（认领过期 = ticketS + 30 分钟），结束还原。
# Both sides temporarily raise the idle limit and shorten the per-ticket limit (claim expiry = ticketS + 30 min); restored on exit.
PATCH='s/maxIdlePolls: 3,/maxIdlePolls: 70, mainCheckEvery: 1,/; s/ticketS: 3600/ticketS: 900/'
grep -q "maxIdlePolls: 3," "$CFG" && grep -q "ticketS: 3600" "$CFG" || { echo "配置不是预期的样子，不改 / config not as expected"; exit 1; }
sed -i '' "$PATCH" "$CFG"; R "cd $RREPO && git pull -q --ff-only && sed -i '$PATCH' .sandcastle/sandcastle.config.ts"
trap '(cd "$ACC_REPO" && git checkout -- .sandcastle/sandcastle.config.ts); R "cd $RREPO && git checkout -- .sandcastle/sandcastle.config.ts"' EXIT

# 本机：带范围起控制进程，日志 $D/mac-<场景>.log。 / Local: start a scoped controller, log to $D/mac-<scenario>.log.
mac_start() { # <场景 / scenario> <范围 / scope>
  (cd "$ACC_REPO" && git pull -q --ff-only; exec timeout 7200 $(dlx "$ACC_VERSION") run --scope "$2") > "$D/mac-$1.log" 2>&1 &
  echo $! > "$D/run.pid"
}
# 远端：同样起控制进程，日志 ~/acc-<场景>.log。 / Remote: same, log to ~/acc-<scenario>.log.
aws_start() { # <场景 / scenario> <范围 / scope>
  R "cd $RREPO && git pull -q --ff-only; nohup timeout 7200 sandpipe run --scope '$2' > ~/acc-$1.log 2>&1 < /dev/null & echo \$! > ~/acc.pid"
}
aws_kill() { R 'p=$(python3 -c "import json;print(json.load(open(\"sandcastle-acceptance/.sandcastle/logs/run.lock\"))[\"pid\"])" 2>/dev/null); [ -n "$p" ] && kill -9 $p; kill -9 $(cat ~/acc.pid) 2>/dev/null; true'; }
aws_alive() { R 'kill -0 $(cat ~/acc.pid) 2>/dev/null'; }
aws_log() { R "cat ~/acc-$1.log" > "$D/aws-$1.log" 2>/dev/null; }
# 等某个议题有结果（关闭，或挂上 stuck / pr-open 留人审）。 / Waits until a ticket settles (closed, or stuck / pr-open left for a human).
settle() { # <议题号 / number> [秒 / seconds]
  local lim=${2:-5400} i=0
  until [[ $(outcome "$1") =~ ^CLOSED|stuck ]]; do sleep 30; i=$((i + 30)); [ $i -ge "$lim" ] && return 1; done
}
# 两边都停：本机 kill_ctl，远端 kill -9。 / Stops both sides.
stop_all() { alive && kill_ctl; aws_kill; sleep 5; }

SCEN=${*:-M1 M2 M3 M4}

if [[ " $SCEN " == *" M1 "* ]]; then
  label acc-m1-mac; label acc-m1-aws
  a=$(ticket "Acceptance M1 mac scope" "$(drill_body acc_m1_mac '')" --label acc-m1-mac)
  b=$(ticket "Acceptance M1 aws scope" "$(drill_body acc_m1_aws '')" --label acc-m1-aws)
  mac_start m1 label:acc-m1-mac; aws_start m1 label:acc-m1-aws
  settle "$a"; settle "$b"; stop_all; mv "$D/run.log" "$D/m1-extra.log" 2>/dev/null; aws_log m1
  oa=$(outcome "$a"); ob=$(outcome "$b")
  cross=$(( $(grep -cE "#$b([^0-9]|$)" "$D/mac-m1.log") + $(grep -cE "#$a([^0-9]|$)" "$D/aws-m1.log") ))
  ACC_ID=M1; [[ $oa == CLOSED*" 1 1" && $ob == CLOSED*" 1 1" ]] && [ "$cross" -eq 0 ] && verdict ✓ "Mac 只做 #${a}、AWS 只做 #${b}，各一个 PR 已合并，日志里没碰对方的议题" || verdict ✗ "#$a $oa / #$b $ob cross=$cross"
fi

if [[ " $SCEN " == *" M2 "* ]]; then
  label acc-m2
  t=$(ticket "Acceptance M2 overlapping scope" "$(drill_body acc_m2 '')" --label acc-m2)
  mac_start m2 label:acc-m2; aws_start m2 label:acc-m2
  settle "$t"; stop_all; aws_log m2
  o=$(outcome "$t"); taken=$(cat "$D/mac-m2.log" "$D/aws-m2.log" | grep -cE "#$t (已被 .* 认领|.*claimed by)")
  ACC_ID=M2; [[ $o == CLOSED*" 1 1" ]] && [ "$taken" -gt 0 ] && verdict ✓ "#$t 两边范围重叠，只开一个 PR 已合并，另一边日志写了已被认领（$taken 次）" || verdict ✗ "#$t $o taken=$taken"
fi

if [[ " $SCEN " == *" M3 "* ]]; then
  label acc-m3
  t=$(ticket "Acceptance M3 claim holder killed" "$(drill_body acc_m3 '')" --label acc-m3)
  mac_start m3 label:acc-m3
  waitfor_mac() { local i=0; until grep -qE "^\[implement-$t" "$D/mac-m3.log" 2>/dev/null; do sleep 5; i=$((i + 5)); [ $i -ge 1800 ] && return 1; done; return 0; }
  if waitfor_mac; then sleep 5; kill_ctl; echo "killed mac $(date +%T)" >> "$D/m3.txt"; fi
  aws_start m3 label:acc-m3
  settle "$t" 7200; stop_all; aws_log m3
  o=$(outcome "$t"); took=$(cmt "$t" | grep -cE "本机接手了这|has taken over the ticket"); waited=$(grep -cE "#$t (已被 .* 认领|.*claimed by)" "$D/aws-m3.log")
  ACC_ID=M3; grep -q killed "$D/m3.txt" 2>/dev/null && [[ $o == CLOSED*" 1 1" ]] && [ "$took" -eq 1 ] && [ "$waited" -gt 0 ] && verdict ✓ "#$t Mac 被 kill -9 后 AWS 先跳过（$waited 次），过期后接手一次，只开一个 PR 已合并" || verdict ✗ "#$t $o took=$took waited=$waited"
fi

if [[ " $SCEN " == *" M4 "* ]]; then
  # 坏 main 只有兜底完整测试会发现，它只在「按依赖选测试」的议题合并后跑：DRILL_SELECTED 让门槛报 selected 并跳过坏测试，
  # mainCheckEvery: 1 让两边各合一个就各跑一次兜底，两边几乎同时发现 main 坏了。
  # A broken main is only caught by the fallback full run, which runs after dependency-selected merges: DRILL_SELECTED makes the gate
  # report selected and skip the broken test, and mainCheckEvery: 1 makes each side run the fallback after one merge, nearly at once.
  label acc-m4-mac; label acc-m4-aws
  (cd "$ACC_REPO" && git pull -q --ff-only && printf 'def test_main_broken_drill() -> None:\n    assert 1 + 1 == 3\n' > tests/test_main_broken_drill.py && touch DRILL_SELECTED && git add tests/test_main_broken_drill.py DRILL_SELECTED && git commit -qm "验收 M4：故意弄坏 main" && git push -q)
  a=$(ticket "Acceptance M4 mac while main is broken" "$(drill_body acc_m4_mac '')" --label acc-m4-mac)
  b=$(ticket "Acceptance M4 aws while main is broken" "$(drill_body acc_m4_aws '')" --label acc-m4-aws)
  mac_start m4 label:acc-m4-mac; aws_start m4 label:acc-m4-aws
  i=0; until [ "$(mb)" -gt 0 ] || [ $i -ge 3600 ]; do sleep 15; i=$((i + 15)); done
  sleep 240; n=$(mb); stop_all; aws_log m4
  oa=$(outcome "$a"); ob=$(outcome "$b")
  ran=$(cat "$D/mac-m4.log" "$D/aws-m4.log" | grep -cE "🛡 (main 兜底完整测试失败|Fallback full run on main failed)")
  ACC_ID=M4; [ "$n" -eq 1 ] && [ "$ran" -ge 2 ] && verdict ✓ "两边各跑了兜底（失败 $ran 次），只开了一个 main-broken 议题" || verdict ✗ "main-broken=$n ran=$ran #${a} $oa / #${b} $ob"
  (cd "$ACC_REPO" && for k in $(gh issue list --state open --label sandcastle:main-broken --json number --jq '.[].number'); do gh issue close "$k" -c "验收 M4 演练结束" >/dev/null; done
   git pull -q --ff-only && git rm -q tests/test_main_broken_drill.py DRILL_SELECTED && git commit -qm "验收 M4：修回 main" && git push -q)
fi
