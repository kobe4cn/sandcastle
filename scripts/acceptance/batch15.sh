# 第十五批：按指派人分议题（#370、#456）。两个人两台机器：本机 Mac 用主账号，远端 Linux（AWS）用第二个 GitHub 账号，
# 两边都设 assignee:@me（再加一个场景标签，免得扫到仓库里别的议题）。
# A1 各自指派各做各的；A2 同一个议题指派给两人只开一个 PR；A3 做到一半改派给另一人，不重复开工；
# A4 没指派人的议题两边抢，只有一边做（#456）；A5 scope.required 时没设范围拒绝启动。
# Batch 15: scoping by assignee (#370, #456). Two people on two machines: the local Mac on the main account, a remote Linux box (AWS)
# on a second GitHub account; both set assignee:@me (plus a scenario label so other tickets in the repo stay out).
# A1 each does the tickets assigned to them; A2 a ticket assigned to both opens one PR; A3 reassigned mid-run, no duplicate work;
# A4 an unassigned ticket is raced by both, only one side does it (#456); A5 scope.required refuses to start without a scope.
#
# 用法 / Usage: ACC_REMOTE=ubuntu@<ip> ACC_REMOTE_KEY=~/.ssh/<key>.pem ACC_ME=<主账号/main login> ACC_OTHER=<第二账号/second login> \
#   SANDPIPE_BIN=<本地构建/local build>/dist/cli.js bash batch15.sh [A1 A2 A3 A4 A5]
# 远端要求 / Remote needs: ~/sandcastle-acceptance 克隆好、.sandcastle/.env 就位、gh 登录第二个账号、全局装了同一版本的 sandpipe。
#   / cloned, .env in place, gh logged in as the second account, same sandpipe installed globally.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
: "${ACC_REMOTE:?ACC_REMOTE=user@host}" "${ACC_REMOTE_KEY:?ACC_REMOTE_KEY=path}" "${ACC_ME:?ACC_ME=login}" "${ACC_OTHER:?ACC_OTHER=login}"
R() { ssh -o ConnectTimeout=15 -i "$ACC_REMOTE_KEY" "$ACC_REMOTE" "$@"; }
RREPO='~/sandcastle-acceptance'
CFG=$ACC_REPO/.sandcastle/sandcastle.config.ts
label() { (cd "$ACC_REPO" && gh label create "$1" --color 888888 --force >/dev/null 2>&1); }
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }

# 两边临时放宽空转上限，结束还原。 / Both sides temporarily raise the idle limit; restored on exit.
PATCH='s/maxIdlePolls: 3,/maxIdlePolls: 70,/'
grep -q "maxIdlePolls: 3," "$CFG" || { echo "配置不是预期的样子，不改 / config not as expected"; exit 1; }
sed -i '' "$PATCH" "$CFG"; R "cd $RREPO && git pull -q --ff-only && sed -i '$PATCH' .sandcastle/sandcastle.config.ts"
trap '(cd "$ACC_REPO" && git checkout -- .sandcastle/sandcastle.config.ts); R "cd $RREPO && git checkout -- .sandcastle/sandcastle.config.ts"' EXIT

mac_start() { # <场景 / scenario> <范围 / scope>
  (cd "$ACC_REPO" && git pull -q --ff-only; exec timeout 7200 $(dlx "$ACC_VERSION") run --scope "$2") > "$D/mac-$1.log" 2>&1 &
  echo $! > "$D/run.pid"
}
aws_start() { # <场景 / scenario> <范围 / scope>
  R "cd $RREPO && git pull -q --ff-only; nohup timeout 7200 sandpipe run --scope '$2' > ~/acc-$1.log 2>&1 < /dev/null & echo \$! > ~/acc.pid"
}
aws_kill() { R 'p=$(python3 -c "import json;print(json.load(open(\"sandcastle-acceptance/.sandcastle/logs/run.lock\"))[\"pid\"])" 2>/dev/null); [ -n "$p" ] && kill -9 $p; kill -9 $(cat ~/acc.pid) 2>/dev/null; true'; }
aws_log() { R "cat ~/acc-$1.log" > "$D/aws-$1.log" 2>/dev/null; }
settle() { # <议题号 / number> [秒 / seconds]
  local lim=${2:-5400} i=0
  until [[ $(outcome "$1") =~ ^CLOSED|stuck ]]; do sleep 30; i=$((i + 30)); [ $i -ge "$lim" ] && return 1; done
}
stop_all() { alive && kill_ctl; aws_kill; sleep 5; }
# 某个日志里提到某个议题的次数（不算 🧹 收尾清理行）。 / How often a log mentions a ticket (cleanup 🧹 lines excluded).
seen() { grep -vE "^ *🧹" "$D/$1" 2>/dev/null | grep -cE "#$2([^0-9]|$)"; }
claimed() { cat "$D/mac-$1.log" "$D/aws-$1.log" | grep -cE "#$2 (已被 .* 认领|.*claimed by)"; }

SCEN=${*:-A1 A2 A3 A4 A5}

if [[ " $SCEN " == *" A1 "* ]]; then
  label acc-a1
  a=$(ticket "Acceptance A1 assigned to $ACC_ME" "$(drill_body acc_a1_me '')" --label acc-a1 --assignee "$ACC_ME")
  b=$(ticket "Acceptance A1 assigned to $ACC_OTHER" "$(drill_body acc_a1_other '')" --label acc-a1 --assignee "$ACC_OTHER")
  mac_start a1 assignee:@me,label:acc-a1; aws_start a1 assignee:@me,label:acc-a1
  settle "$a"; settle "$b"; stop_all; aws_log a1
  oa=$(outcome "$a"); ob=$(outcome "$b"); cross=$(( $(seen mac-a1.log "$b") + $(seen aws-a1.log "$a") ))
  ACC_ID=A1; [[ $oa == CLOSED*" 1 1" && $ob == CLOSED*" 1 1" ]] && [ "$cross" -eq 0 ] && verdict ✓ "Mac 只做指派给 $ACC_ME 的 #${a}、AWS 只做指派给 $ACC_OTHER 的 #${b}，各一个 PR 已合并，互不碰" || verdict ✗ "#$a $oa / #$b $ob cross=$cross"
fi

if [[ " $SCEN " == *" A2 "* ]]; then
  label acc-a2
  t=$(ticket "Acceptance A2 assigned to both" "$(drill_body acc_a2 '')" --label acc-a2 --assignee "$ACC_ME,$ACC_OTHER")
  mac_start a2 assignee:@me,label:acc-a2; aws_start a2 assignee:@me,label:acc-a2
  settle "$t"; stop_all; aws_log a2
  o=$(outcome "$t"); c=$(claimed a2 "$t")
  ACC_ID=A2; [[ $o == CLOSED*" 1 1" ]] && [ "$c" -gt 0 ] && verdict ✓ "#$t 指派给两人，只开一个 PR 已合并，另一边写了已被认领（$c 次）" || verdict ✗ "#$t $o claimed=$c"
fi

if [[ " $SCEN " == *" A3 "* ]]; then
  # 先指派给主账号，Mac 开工后改派给第二账号：AWS 这时才看得到它，但认领还在 Mac 手里，应该跳过。
  # Assigned to the main account first; once the Mac starts, reassign to the second: AWS sees it only now, but the Mac holds the claim.
  label acc-a3
  t=$(ticket "Acceptance A3 reassigned mid-run" "$(drill_body acc_a3 '')" --label acc-a3 --assignee "$ACC_ME")
  mac_start a3 assignee:@me,label:acc-a3; aws_start a3 assignee:@me,label:acc-a3
  i=0; until grep -qE "^\[implement-$t" "$D/mac-a3.log" 2>/dev/null || [ $i -ge 1800 ]; do sleep 5; i=$((i + 5)); done
  (cd "$ACC_REPO" && gh issue edit "$t" --remove-assignee "$ACC_ME" --add-assignee "$ACC_OTHER" >/dev/null); echo "reassigned $(date +%T)" >> "$D/a3.txt"
  settle "$t"; stop_all; aws_log a3
  o=$(outcome "$t"); c=$(claimed a3 "$t"); took=$(cmt "$t" | grep -cE "本机接手了这|has taken over the ticket")
  ACC_ID=A3; [[ $o == CLOSED*" 1 1" ]] && [ "$took" -eq 0 ] && verdict ✓ "#$t 做到一半改派，只开一个 PR 已合并，AWS 没接手（已被认领 $c 次）" || verdict ✗ "#$t $o claimed=$c took=$took"
fi

if [[ " $SCEN " == *" A4 "* ]]; then
  label acc-a4
  t=$(ticket "Acceptance A4 unassigned, first claim wins" "$(drill_body acc_a4 '')" --label acc-a4)
  mac_start a4 assignee:@me,label:acc-a4; aws_start a4 assignee:@me,label:acc-a4
  settle "$t"; stop_all; aws_log a4
  o=$(outcome "$t"); c=$(claimed a4 "$t")
  ACC_ID=A4; [[ $o == CLOSED*" 1 1" ]] && [ "$c" -gt 0 ] && verdict ✓ "#$t 没指派人，两边都看得到，只开一个 PR 已合并，另一边写了已被认领（$c 次）" || verdict ✗ "#$t $o claimed=$c"
fi

if [[ " $SCEN " == *" A5 "* ]]; then
  # 临时加 scope: { required: true }，不带范围启动应当很快拒绝。 / Temporarily add scope.required; starting without a scope must refuse.
  sed -i '' 's/maxIdlePolls: 70,/maxIdlePolls: 70, scope: { required: true },/' "$CFG"
  (cd "$ACC_REPO" && env -u SANDCASTLE_SCOPE timeout 120 $(dlx "$ACC_VERSION") run) > "$D/mac-a5.log" 2>&1; rc=$?
  sed -i '' 's/ scope: { required: true },//' "$CFG"
  ACC_ID=A5; [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ] && grep -qiE "scope|范围" "$D/mac-a5.log" && verdict ✓ "scope.required 时没设范围，启动即拒绝（exit $rc）" || verdict ✗ "rc=$rc"
fi
