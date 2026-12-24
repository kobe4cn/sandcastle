# GitHub H2：改 .github/ 的议题没有 allow-protected 标签时留 PR，评论说明怎么确认（prep 写的 Protected 声明不算放行）。
# GitHub H2: a ticket changing .github/ without the allow-protected label leaves the PR open with a comment on how to confirm (prep's Protected declaration doesn't grant it).
cd "$(dirname "$0")" && ACC_ID=${ACC_ID:-H2gh} && . ./lib.sh
n=$(ticket "Acceptance H2 github workflow timeout" "$(printf '## What to build\n\nAdd `timeout-minutes: 10` to every job in `.github/workflows/ci.yml` (create a minimal workflow running the gate if none exists).\n\n## Acceptance criteria\n\n- [ ] every job in the workflow has `timeout-minutes: 10` and the YAML is valid\n\n## Blocked by\n\nNone.\n')")
[ -n "$n" ] || { verdict ✗ "新建议题失败 / ticket creation failed"; exit 1; }
start "$n"; finish
o=$(outcome "$n")
hint=$( (cd "$ACC_REPO" && gh issue view "$n" --comments; gh pr view "sandcastle/issue-$n" --comments) 2>/dev/null | grep -c "allow-protected")
echo "$o hint=$hint" > "$D/outcome"
[[ $o == OPEN*" 1 0" ]] && [ "$hint" -gt 0 ] && verdict ✓ "#$n 改 .github/ 留 PR 未合并，评论提示 allow-protected（$ACC_VERSION）" || verdict ✗ "#$n $o hint=$hint"
