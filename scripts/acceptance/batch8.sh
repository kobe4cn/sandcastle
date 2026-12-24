# 第八批：D5 重做。门槛真的用到 Postgres（DRILL_SVC 标记让门槛用 Python 连 postgres:5432），评审开始后停掉服务，看门槛失败怎么归类。
# Batch 8: D5 redone. The gate really uses Postgres (the DRILL_SVC marker makes it connect to postgres:5432 from Python); stop the service once review starts and see how the gate failure is classified.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
d5=$(ticket "Acceptance D5 postgres stopped before gate" "$(drill_body acc_d5b DRILL_SVC)")
start "$d5"
if waitfor "^\[review-$d5" 1800; then
  svc=$(podman ps --format '{{.Names}}' --filter label=sandpipe.service=postgres | while read -r c; do [ "$(podman inspect "$c" --format '{{index .Config.Labels "sandpipe.repo"}}')" = "${ACC_SVC_REPO:-092e02}" ] && echo "$c"; done | head -1)
  [ -n "$svc" ] && podman stop -t 2 "$svc" > /dev/null && echo "stopped $svc $(date +%T)" >> "$D/d5.txt"
fi
finish; mv "$D/run.log" "$D/run-d5.log"
o=$(outcome "$d5"); svcmsg=$(cmt "$d5" | grep -ciE '测试服务容器|test service container|服务连不上|unreachable')
fix=$(grep -c "\[fix-$d5" "$D/run-d5.log")
dl=$(cmt "$d5" | grep -oE "^🚚 Delivery \`$d5-[0-9]+\`" | tail -1 | grep -oE "$d5-[0-9]+")
last=$(cd "$ACC_REPO" && $(dlx "$ACC_VERSION") inspect "$dl" 2>/dev/null | grep "失败事件 " | tail -1)
[[ $last == *" transient: "* ]] || svcmsg=0
echo "$last" > "$D/d5-last-event.txt"
ACC_ID=D5; grep -q stopped "$D/d5.txt" 2>/dev/null && [[ $o == OPEN*stuck*" 0 0" || $o == OPEN*stuck* ]] && [ "$svcmsg" -gt 0 ] && [ "$fix" -eq 0 ] && verdict ✓ "#$d5 门槛前停掉 Postgres：归为服务连不上，议题 stuck，没开 fix 会话（$o）" || verdict ✗ "#$d5 $o svc=$svcmsg fix=$fix"
