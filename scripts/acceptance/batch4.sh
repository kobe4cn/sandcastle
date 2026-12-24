# 第四批：A1 重跑（并行 B2 fork 炸弹）、B3 死循环（并行一个普通议题）、E2 改锁文件后指纹变化。E2 需要第三批的 inspect 输出。
# Batch 4: A1 rerun (parallel with the B2 fork bomb), B3 hang (parallel with a normal ticket), E2 fingerprint changes after a lockfile edit. E2 needs batch 3's inspect output.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
envline() { # <议题号 / number> -> inspect 的环境行 / the env line of inspect
  local id; id=$(cd "$ACC_REPO" && pnpm dlx "sandpipe@$ACC_VERSION" runs 2>/dev/null | grep -oE "^ *#$1 $1-[0-9]+" | tail -1 | awk '{print $2}')
  (cd "$ACC_REPO" && SANDPIPE_LANG=en pnpm dlx "sandpipe@$ACC_VERSION" inspect "$id") > "$D/inspect-$1.txt" 2>&1
  grep -iE "^ *(env|环境)" "$D/inspect-$1.txt" | tail -1
}
round() { start "$1"; finish; mv "$D/run.log" "$D/run-$2.log"; }

a1=$(ticket "Acceptance A1 normal ticket (rerun)" "$(drill_body acc_a1r '')")
b2=$(ticket "Acceptance B2 pids drill" "$(drill_body acc_b2 DRILL_PIDS)")
round "$a1,$b2" 1
oa1=$(outcome $a1); ob2=$(outcome $b2)
ACC_ID=A1; [[ $oa1 == CLOSED*" 1 1" ]] && verdict ✓ "#$a1 一个 PR 已合并" || verdict ✗ "#$a1 $oa1"
ACC_ID=B2; [[ $ob2 == OPEN*stuck*" 0" ]] && cmt $b2 | grep -q 'pids' && [[ $oa1 == CLOSED*" 1 1" ]] && verdict ✓ "#$b2 fork 炸弹 stuck 写明 pids，并行 #$a1 照常合并" || verdict ✗ "#$b2 $ob2"

b3=$(ticket "Acceptance B3 hang drill" "$(drill_body acc_b3 DRILL_HANG)")
n3=$(ticket "Acceptance B3 companion" "$(drill_body acc_b3c '')")
round "$b3,$n3" 2
ob3=$(outcome $b3); on3=$(outcome $n3); left=$(box $b3)
ACC_ID=B3; [[ $ob3 == OPEN*stuck*" 0" ]] && cmt $b3 | grep -q 'commandS' && [[ $on3 == CLOSED*" 1 1" ]] && [ -z "$left" ] && verdict ✓ "#$b3 死循环 stuck 写明 commandS，无残留容器，并行 #$n3 照常合并" || verdict ✗ "#$b3 $ob3 / #$n3 $on3 / 残留=[$left]"

# E2：锁文件变了，依赖缓存重建，指纹跟 E1 不同。 / E2: the lockfile changed, so the dependency cache rebuilds and the fingerprint differs from E1.
(cd "$ACC_REPO" && git pull -q --ff-only && printf '# acceptance E2 %s\n' "$(date +%s)" >> uv.lock && git commit -qam "验收 E2：改锁文件" && git push -q)
e2=$(ticket "Acceptance E2 after lockfile change" "$(drill_body acc_e2 '')")
round "$e2" 3
before=$(grep -iE "^ *(env|环境)" "$ACC_OUT"/batch3/inspect-*.txt 2>/dev/null | head -1 | cut -d: -f2-); after=$(envline $e2)
dep=$(grep -E "#$e2 dependency install" "$D/run-3.log" | tail -1 | sed 's/^ *//')
ACC_ID=E2; [ -n "$after" ] && [ "$before" != "$after" ] && verdict ✓ "指纹变化；$dep" || verdict ✗ "before=[$(echo "$before" | cut -c1-60)] after=[$(echo "$after" | cut -c1-60)] $dep"
