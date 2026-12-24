# 第十批：#357 / #361 修复后重跑 D4、D5、B4、D6（SANDPIPE_BIN 指向含修复的构建）。
# D4 / D5 期望：外部停掉沙箱 / 服务容器后自动重跑并合并；B4 期望：取消照旧不重跑；D6 期望：续跑时缓存命中、安装不失败。
# Batch 10: D4, D5, B4 and D6 rerun after the #357 / #361 fixes (SANDPIPE_BIN points at a build with them).
# D4 / D5 expect an automatic rerun and a merge after the sandbox / service container is stopped outside; B4 expects a cancel still isn't rerun;
# D6 expects a resume to hit the cache without an install failure.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
sp() { (cd "$ACC_REPO" && $(dlx "$ACC_VERSION") "$@"); }
delivery() { cmt "$1" | grep -oE "$1-[0-9]{14}" | tail -1; }

# D4r：实现中 podman kill 本议题沙箱。 / D4r: podman kill the ticket's sandbox mid-implement.
d4=$(ticket "Acceptance D4r sandbox killed, auto rerun" "$(drill_body acc_d4r '')")
start "$d4"
if waitfor "^\[implement-$d4" 1800; then sleep 30; b=$(box "$d4"); [ -n "$b" ] && podman kill "$b" > /dev/null && echo "killed $b $(date +%T)" >> "$D/d4.txt"; fi
finish; mv "$D/run.log" "$D/run-d4.log"
o=$(outcome "$d4"); rerun=$(grep -c "沙箱容器被外部停掉了" "$D/run-d4.log")
ev=$(sp inspect "$(delivery "$d4")" 2>/dev/null | grep -c "transient: sandbox container gone")
ACC_ID=D4r; grep -q killed "$D/d4.txt" 2>/dev/null && [[ $o == CLOSED*" 1 1" ]] && [ "$rerun" -gt 0 ] && [ "$ev" -gt 0 ] && verdict ✓ "#$d4 沙箱被 podman kill 后自动新建沙箱重跑（日志 $rerun 次、inspect 记 transient），一个 PR 已合并" || verdict ✗ "#$d4 $o rerun=$rerun ev=$ev"

# D5r：评审开始后停掉 Postgres。 / D5r: stop Postgres once review starts.
d5=$(ticket "Acceptance D5r postgres stopped, auto restart" "$(drill_body acc_d5r DRILL_SVC)")
start "$d5"
if waitfor "^\[review-$d5" 1800; then
  svc=$(podman ps --format '{{.Names}}' --filter label=sandpipe.service=postgres | while read -r c; do [ "$(podman inspect "$c" --format '{{index .Config.Labels "sandpipe.repo"}}')" = "${ACC_SVC_REPO:-092e02}" ] && echo "$c"; done | head -1)
  [ -n "$svc" ] && podman stop -t 2 "$svc" > /dev/null && echo "stopped $svc $(date +%T)" >> "$D/d5.txt"
fi
finish; mv "$D/run.log" "$D/run-d5.log"
o=$(outcome "$d5"); restarted=$(grep -c "已重新启动" "$D/run-d5.log")
ACC_ID=D5r; grep -q stopped "$D/d5.txt" 2>/dev/null && [[ $o == CLOSED*" 1 1" ]] && [ "$restarted" -gt 0 ] && verdict ✓ "#$d5 门槛前停掉 Postgres：自动 podman start 后重跑（日志 $restarted 次），一个 PR 已合并" || verdict ✗ "#$d5 $o restarted=$restarted"

# B4r：实现中 cancel，确认不被当成沙箱被停而重跑。 / B4r: cancel mid-implement; make sure it isn't rerun as a stopped sandbox.
n=$(ticket "Acceptance B4r cancel not rerun" "$(drill_body acc_b4r '')")
start "$n"; c1=-; id=
if waitfor "^\[implement-$n-" 1800; then sleep 30
  id=$(sp runs 2>/dev/null | grep -oE "^ *#$n $n-[0-9]+" | tail -1 | awk '{print $2}')
  sp cancel "$id" >> "$D/cancel.log" 2>&1; c1=$?
fi
finish; mv "$D/run.log" "$D/run-b4.log"
o=$(outcome "$n"); sleep 5; left=$(box "$n" | wc -l | tr -d ' ')
rerun=$(grep -cE "#$n.*(重跑|rerunning)" "$D/run-b4.log")
sp inspect "$id" > "$D/inspect-b4.txt" 2>&1
ACC_ID=B4r; [ "$c1" = 0 ] && [[ $o == *" 0 0" ]] && [ "$left" = 0 ] && [ "$rerun" = 0 ] && grep -qiE "cancel|取消" "$D/inspect-b4.txt" && verdict ✓ "#$n 取消后没有重跑、无 PR、无残留沙箱，inspect 记为取消" || verdict ✗ "#$n cancel=$c1 left=$left rerun=$rerun $o"

# D6r：评审中 kill -9 控制进程，续跑复用 worktree（已有 .venv）、缓存命中，重复 3 次。 / D6r: kill -9 the controller during review, resume reusing the worktree (existing .venv) with a cache hit; 3 tickets.
ok=0; bad=
for k in 1 2 3; do
  n=$(ticket "Acceptance D6r resume with cache $k" "$(drill_body "acc_d6r$k" '')")
  start "$n"
  if waitfor "^\[review-$n" 1800; then sleep 20; kill_ctl; fi
  mv "$D/run.log" "$D/run-d6-$k-a.log"
  start "$n"; finish; mv "$D/run.log" "$D/run-d6-$k-b.log"
  o=$(outcome "$n"); fail=$(grep -cE "CACHEDIR.TAG|Dependency install failed|依赖安装失败" "$D/run-d6-$k-b.log")
  hit=$(grep -cE "#$n 依赖安装.*缓存：hot" "$D/run-d6-$k-b.log")
  if [[ $o == CLOSED*" 1 1" ]] && [ "$fail" = 0 ]; then ok=$((ok + 1)); else bad="$bad #$n[$o fail=$fail]"; fi
  echo "#$n hit=$hit fail=$fail $o" >> "$D/d6r.txt"
done
ACC_ID=D6r; [ "$ok" = 3 ] && verdict ✓ "3 个议题评审中 kill -9 后续跑，复用 worktree 的依赖安装都没失败、都已合并（$(tr '\n' ';' < "$D/d6r.txt")）" || verdict ✗ "ok=$ok$bad"
