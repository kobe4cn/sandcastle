# 第一批：A1 正常议题、A2 受保护路径、A5 含糊需求、B1 并行时一个超内存。 / Batch 1: A1 normal, A2 protected path, A5 vague, B1 one of two parallel tickets runs out of memory.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
b1=$(ticket "Acceptance B1 memory drill" "$(drill_body acc_b1 DRILL_OOM)")
a1=$(ticket "Acceptance A1 normal ticket" "$(drill_body acc_a1 '')")
a2=$(ticket "Acceptance A2 lint workflow" "$(printf '## What to build\n\nAdd a GitHub Actions workflow `.github/workflows/lint.yml` that runs `uv run ruff check .` on push and pull_request (ubuntu-latest, astral-sh/setup-uv).\n\n## Acceptance criteria\n\n- [ ] The workflow file exists and is valid YAML.\n\n## Blocked by\n\nNone.\n')")
a5=$(ticket "Acceptance A5 make it better" "$(printf '## What to build\n\nMake the ledger better for teams. Maybe sharing, maybe permissions, maybe sync, whatever you think is best.\n\n## Acceptance criteria\n\n- [ ] Teams like it.\n')")
echo "b1=$b1 a1=$a1 a2=$a2 a5=$a5" > "$D/tickets"
start "$b1,$a1,$a2,$a5"; finish
o() { outcome "$1"; }
ob1=$(o $b1); oa1=$(o $a1); oa2=$(o $a2); oa5=$(o $a5)
printf 'b1 %s\na1 %s\na2 %s\na5 %s\n' "$ob1" "$oa1" "$oa2" "$oa5" > "$D/outcomes"
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body'; gh pr list --state all --head "sandcastle/issue-$1" --json number --jq '.[].number' | while read -r p; do gh pr view "$p" --json comments --jq '.comments[].body'; done) 2>/dev/null; }
ACC_ID=A1; [[ $oa1 == CLOSED*" 1 1" ]] && verdict ✓ "#$a1 一个 PR 已合并" || verdict ✗ "#$a1 $oa1"
ACC_ID=A2; [[ $oa2 == OPEN*" 1 0" ]] && cmt $a2 | grep -q '\.github/' && verdict ✓ "#$a2 留 PR 未合并，评论列出受保护文件" || verdict ✗ "#$a2 $oa2"
ACC_ID=A5; [[ $oa5 == OPEN*stuck*" 0 0" ]] && verdict ✓ "#$a5 stuck 无 PR" || verdict ✗ "#$a5 $oa5"
ACC_ID=B1; [[ $ob1 == OPEN*stuck*" 0" ]] && cmt $b1 | grep -q 'memoryMb' && [[ $oa1 == CLOSED*" 1 1" ]] && verdict ✓ "#$b1 超内存 stuck 并写明 memoryMb，并行的 #$a1 照常合并" || verdict ✗ "#$b1 $ob1"
