# 第七批：D4 实现中 podman kill 沙箱、D5 停 Postgres 服务、D6 回滚到上一版本续跑、A4 main 被弄坏。
# Batch 7: D4 podman kill the sandbox mid-implement, D5 stop Postgres, D6 resume on the previous version, A4 a broken main.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
PREV=${ACC_PREV:-0.3.20}

# D4：实现中 podman kill 本议题沙箱。已知限制（#357）：议题 stuck，不自动重试。 / D4: podman kill the ticket's sandbox mid-implement. Known limitation (#357): stuck, no automatic retry.
d4=$(ticket "Acceptance D4 sandbox killed" "$(drill_body acc_d4 '')")
start "$d4"
if waitfor "^\[implement-$d4" 1800; then sleep 30; b=$(box "$d4"); [ -n "$b" ] && podman kill "$b" > /dev/null && echo "killed box $(date +%T)" >> "$D/d4.txt"; fi
finish; mv "$D/run.log" "$D/run-d4.log"
o=$(outcome "$d4"); gone=$(cmt "$d4" | grep -cE '沙箱容器已经不在了|sandbox container is gone')
ACC_ID=D4; grep -q killed "$D/d4.txt" 2>/dev/null && [[ $o == OPEN*stuck*" 0 0" ]] && [ "$gone" -gt 0 ] && verdict ✓ "#$d4 沙箱被 podman kill 后如实报告容器不在了，议题 stuck、无 PR（已知限制 #357：不自动重试）" || verdict ✗ "#$d4 $o gone=$gone"

# D5：实现中停掉本仓库的 Postgres 服务容器。 / D5: stop this repo's Postgres service container mid-implement.
d5=$(ticket "Acceptance D5 postgres stopped" "$(drill_body acc_d5 '')")
start "$d5"
if waitfor "^\[implement-$d5" 1800; then
  svc=$(podman ps --format '{{.Names}}' --filter label=sandpipe.service=postgres | while read -r c; do [ "$(podman inspect "$c" --format '{{index .Config.Labels "sandpipe.repo"}}')" = "${ACC_SVC_REPO:-092e02}" ] && echo "$c"; done | head -1)
  [ -n "$svc" ] && podman stop -t 2 "$svc" > /dev/null && echo "stopped $svc $(date +%T)" >> "$D/d5.txt"
fi
finish; mv "$D/run.log" "$D/run-d5.log"
o=$(outcome "$d5"); svcmsg=$(cmt "$d5" | grep -ciE 'ECONNREFUSED|服务不可达|service unreachable')
ACC_ID=D5; grep -q stopped "$D/d5.txt" 2>/dev/null && [[ $o == OPEN*stuck*" 0 0" ]] && [ "$svcmsg" -gt 0 ] && verdict ✓ "#$d5 停掉 Postgres 后归为服务不可达，议题 stuck、无 PR（已知限制：服务只在 run 启动时创建）" || verdict ✗ "#$d5 $o svc=$svcmsg"

# D6：实现中 kill -9，用上一版本续跑。 / D6: kill -9 mid-implement, then resume on the previous version.
d6=$(ticket "Acceptance D6 resume on previous version" "$(drill_body acc_d6 '')")
start "$d6"
if waitfor "^\[implement-$d6" 1800; then sleep 30; kill_ctl; echo "killed $(date +%T)" >> "$D/d6.txt"; fi
mv "$D/run.log" "$D/run-d6a.log"
start "$d6" "$PREV"; finish; mv "$D/run.log" "$D/run-d6b.log"
o=$(outcome "$d6")
ACC_ID=D6; grep -q killed "$D/d6.txt" 2>/dev/null && [[ $o == CLOSED*" 1 1" ]] && ! grep -qiE 'unreadable|无法读取|corrupt' "$D/run-d6b.log" && verdict ✓ "#$d6 $ACC_VERSION 实现中被杀，$PREV 读得懂状态续跑，一个 PR 已合并" || verdict ✗ "#$d6 $o"

# A4：直接往 main 推一个让测试失败的提交。 / A4: push a commit that breaks the tests straight to main.
(cd "$ACC_REPO" && git pull -q --ff-only && printf 'def test_main_broken_drill() -> None:\n    assert 1 + 1 == 3\n' > tests/test_main_broken_drill.py && git add tests/test_main_broken_drill.py && git commit -qm "验收 A4：故意弄坏 main" && git push -q && git rev-parse HEAD) > "$D/a4-sha"
a4=$(ticket "Acceptance A4 ticket while main is broken" "$(drill_body acc_a4 '')")
start "$a4"; finish; mv "$D/run.log" "$D/run-a4.log"
o=$(outcome "$a4"); mb=$(cd "$ACC_REPO" && gh issue list --state open --label sandcastle:main-broken --json number --jq length)
ACC_ID=A4; [ "$mb" -gt 0 ] && [[ $o != *" 1" ]] && verdict ✓ "main 弄坏后开了 main-broken 议题（$mb 个），#$a4 没在坏 main 上合并（$o）" || verdict ✗ "main-broken=$mb #$a4 $o"
