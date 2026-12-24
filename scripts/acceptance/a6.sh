# A6：不可信作者的议题（作者对库只有 read）→ 不 prep、不实现。 / A6: a ticket from an untrusted author (read-only) is neither prepped nor implemented.
# 用法 / Usage: ACC_ID=A6 ACC_VERSION=0.3.23 bash scripts/acceptance/a6.sh <议题号 / number>
. "$(dirname "$0")/lib.sh"
n=$1
perm=$(gh api "repos/kobe4cn/sandcastle-acceptance/collaborators/$(cd "$ACC_REPO" && gh issue view "$n" --json author --jq .author.login)/permission" --jq .permission)
start "$n"
finish 1800
o=$(outcome "$n")
skip=$(grep -cE "Skipping #$n: author .* lacks write access" "$D/run.log")
case "$o" in
  "OPEN Sandcastle,ready-for-agent,needs-triage 0 0") verdict ✓ "#$n 作者权限 $perm，议题没被 prep、没有 PR，打了 needs-triage 并评论说明（日志跳过 $skip 次）" ;;
  *) verdict ✗ "#$n perm=$perm $o trust=$skip" ;;
esac
