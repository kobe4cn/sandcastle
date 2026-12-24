# 第九批：0.3.22 重跑 D4（评论写明容器不在了、inspect 归 transient）。D5 用 batch8。
# Batch 9: D4 rerun on 0.3.22 (the comment names the gone container, inspect says transient). D5 uses batch8.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
# D4：实现中 podman kill 本议题沙箱。已知限制（#357）：议题 stuck，不自动重试。 / D4: podman kill the ticket's sandbox mid-implement. Known limitation (#357): stuck, no automatic retry.
d4=$(ticket "Acceptance D4 sandbox killed" "$(drill_body acc_d4 '')")
start "$d4"
if waitfor "^\[implement-$d4" 1800; then sleep 30; b=$(box "$d4"); [ -n "$b" ] && podman kill "$b" > /dev/null && echo "killed box $(date +%T)" >> "$D/d4.txt"; fi
finish; mv "$D/run.log" "$D/run-d4.log"
o=$(outcome "$d4"); gone=$(cmt "$d4" | grep -cE '沙箱容器已经不在了|sandbox container is gone')
dl=$(cmt "$d4" | grep -oE "^🚚 Delivery \`$d4-[0-9]+\`" | tail -1 | grep -oE "$d4-[0-9]+")
cls=$(cd "$ACC_REPO" && $(dlx "$ACC_VERSION") inspect "$dl" 2>/dev/null | grep -c "transient: sandbox container gone")
ACC_ID=D4; grep -q killed "$D/d4.txt" 2>/dev/null && [[ $o == OPEN*stuck*" 0 0" ]] && [ "$gone" -gt 0 ] && [ "$cls" -gt 0 ] && verdict ✓ "#$d4 沙箱被 podman kill 后评论写明容器不在了，inspect 归 transient（sandbox container gone），议题 stuck、无 PR（#357：不自动重试）" || verdict ✗ "#$d4 $o gone=$gone cls=$cls"
