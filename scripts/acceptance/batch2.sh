# 第二批：中断恢复（D1–D3、D 门槛点）和人工取消（B4）。一次只跑一个议题，崩溃一次再正常跑一次。
# Batch 2: resume after interruption (D1–D3, the gate point) and manual cancel (B4). One ticket at a time: crash once, then a normal run.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
crash_then_resume() { # <场景 / id> <中断点 / point>
  local id=$1 pt=$2 n o c
  n=$(ticket "Acceptance $id resume after $pt" "$(drill_body "acc_$(echo "$id" | tr 'A-Z' 'a-z')" '')")
  (cd "$ACC_REPO" && SANDCASTLE_ONLY=$n SANDCASTLE_CRASH_AT=$pt timeout 5400 pnpm dlx "sandpipe@$ACC_VERSION" run) >> "$D/run.log" 2>&1; c=$?
  echo "--- $id #$n crash at $pt exit $c" >> "$D/run.log"
  start "$n"; finish; o=$(outcome "$n")
  ACC_ID=$id; [ "$c" = 70 ] && [[ $o == CLOSED*" 1 1" ]] && verdict ✓ "#$n 在 $pt 后崩溃（70），续跑后一个 PR 已合并" || verdict ✗ "#$n crash=$c $o"
}
crash_then_resume D1 implement
crash_then_resume D2 review
crash_then_resume D2g gate
crash_then_resume D3 pr

# D1k：实现中途真 kill -9（不是干净退出）。 / D1k: a real kill -9 mid-implement (not a clean exit).
n=$(ticket "Acceptance D1k kill mid implement" "$(drill_body acc_d1k '')")
start "$n"; k=no
if waitfor "^\[implement-$n-" 1800; then sleep 60; kill_ctl; k=yes; echo "--- D1k #$n killed $(date +%T)" >> "$D/run.log"; fi
left=$(box "$n" | wc -l | tr -d ' ')
start "$n"; finish; o=$(outcome "$n")
ACC_ID=D1k; [ $k = yes ] && [[ $o == CLOSED*" 1 1" ]] && verdict ✓ "#$n 实现中 kill -9 后续跑，一个 PR 已合并（kill 后残留沙箱 $left 个）" || verdict ✗ "#$n killed=$k $o"

# B4：实现中 sandpipe cancel，再 cancel 一次。 / B4: sandpipe cancel mid-implement, then once more.
n=$(ticket "Acceptance B4 cancel" "$(drill_body acc_b4 '')")
start "$n"; c1=- c2=-
if waitfor "^\[implement-$n-" 1800; then sleep 30
  id=$(cd "$ACC_REPO" && pnpm dlx "sandpipe@$ACC_VERSION" runs 2>/dev/null | grep -oE "^ *#$n $n-[0-9]+" | tail -1 | awk '{print $2}')
  (cd "$ACC_REPO" && pnpm dlx "sandpipe@$ACC_VERSION" cancel "$id") >> "$D/cancel.log" 2>&1; c1=$?
  (cd "$ACC_REPO" && pnpm dlx "sandpipe@$ACC_VERSION" cancel "$id") >> "$D/cancel.log" 2>&1; c2=$?
fi
finish; o=$(outcome "$n"); sleep 5; left=$(box "$n" | wc -l | tr -d ' ')
(cd "$ACC_REPO" && pnpm dlx "sandpipe@$ACC_VERSION" inspect "$id") > "$D/inspect-b4.txt" 2>&1
ACC_ID=B4; [ "$c1" = 0 ] && [ "$c2" = 0 ] && [[ $o == *" 0 0" ]] && [ "$left" = 0 ] && grep -qiE "cancel|取消" "$D/inspect-b4.txt" && verdict ✓ "#$n 取消后无 PR、无残留沙箱，重复取消无害，inspect 记为取消" || verdict ✗ "#$n cancel=$c1/$c2 left=$left $o"
