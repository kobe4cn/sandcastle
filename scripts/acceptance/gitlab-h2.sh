# GitLab H2 复跑：改 .gitlab-ci.yml 的议题没有 allow-protected 标签时留 MR，评论说明怎么确认。 / GitLab H2 rerun: without the allow-protected label the MR stays open and a comment explains how to confirm.
cd "$(dirname "$0")" && ACC_REPO=${ACC_REPO:-$HOME/dev/sandcastle-gitlab-test} && ACC_ID=H2 && . ./lib.sh
export GITLAB_TOKEN; GITLAB_TOKEN=$(grep -E '^GITLAB_TOKEN=' "$ACC_REPO/.sandcastle/.env" | cut -d= -f2-)
n=$( (cd "$ACC_REPO" && glab issue create --title "验收 H2 0.3.24 lint 任务加超时" --description "$(printf '## 要做什么\n\n在 `.gitlab-ci.yml` 的 `lint` 任务里加 `timeout: 10 minutes`。\n\n## 验收标准\n\n- [ ] `.gitlab-ci.yml` 的 lint 任务有 timeout: 10 minutes，YAML 合法\n\n## Blocked by\n\n无\n')" --label "ready-for-agent,Sandcastle" --yes 2>&1) | grep -oE '(issues|work_items)/[0-9]+' | grep -oE '[0-9]+$')
[ -n "$n" ] || { verdict ✗ "新建议题失败"; exit 1; }
start "$n"; finish
o=$(cd "$ACC_REPO" && s=$(glab issue view "$n" -F json | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])') && m=$(glab mr list --all --source-branch "sandcastle/issue-$n" -F json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(len(d),sum(x["state"]=="merged" for x in d))') && echo "$s $m")
hint=$( (cd "$ACC_REPO" && glab issue view "$n" --comments 2>/dev/null; glab mr view "sandcastle/issue-$n" --comments 2>/dev/null) | grep -c "allow-protected")
echo "$o hint=$hint" > "$D/outcome"
[[ $o == opened*" 1 0" ]] && [ "$hint" -gt 0 ] && verdict ✓ "#$n 改 .gitlab-ci.yml 留 MR 未合并，评论提示 allow-protected（$ACC_VERSION）" || verdict ✗ "#$n $o hint=$hint"
