# 第十一批：#367（续跑时验收说明丢失）修复后重跑 D5（SANDPIPE_BIN 指向含修复的构建）。
# 期望：评审开始后停掉 Postgres，自动重启重跑、从门槛续跑时带上评审标记里存的验收说明，PR 自动合并。
# Batch 11: rerun D5 after the #367 fix (notes lost on resume; SANDPIPE_BIN points at a build with it).
# Expect: Postgres stopped once review starts, restarted and rerun automatically; the gate-resume carries the notes stored with the reviewed marker and the PR auto-merges.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
sp() { (cd "$ACC_REPO" && $(dlx "$ACC_VERSION") "$@"); }
delivery() { cmt "$1" | grep -oE "$1-[0-9]{14}" | tail -1; }

# D5r2：评审开始后停掉 Postgres。 / D5r2: stop Postgres once review starts.
d5=$(ticket "Acceptance D5r2 postgres stopped, auto restart" "$(drill_body acc_d5r2 DRILL_SVC)")
start "$d5"
if waitfor "^\[review-$d5" 1800; then
  svc=$(podman ps --format '{{.Names}}' --filter label=sandpipe.service=postgres | while read -r c; do [ "$(podman inspect "$c" --format '{{index .Config.Labels "sandpipe.repo"}}')" = "${ACC_SVC_REPO:-092e02}" ] && echo "$c"; done | head -1)
  [ -n "$svc" ] && podman stop -t 2 "$svc" > /dev/null && echo "stopped $svc $(date +%T)" >> "$D/d5.txt"
fi
finish; mv "$D/run.log" "$D/run-d5.log"
o=$(outcome "$d5"); restarted=$(grep -c "已重新启动" "$D/run-d5.log")
ACC_ID=D5r2; grep -q stopped "$D/d5.txt" 2>/dev/null && [[ $o == CLOSED*" 1 1" ]] && [ "$restarted" -gt 0 ] && verdict ✓ "#$d5 门槛前停掉 Postgres：自动 podman start 后重跑（日志 $restarted 次），一个 PR 已合并" || verdict ✗ "#$d5 $o restarted=$restarted"
