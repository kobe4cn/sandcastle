# GitLab 按指派人分议题（#370、#456）。GitLab 测试项目只有一个成员，单账号验证：
# GA1 范围 assignee:@me 时，指派给自己的议题和没指派人的议题都做，日志认出 @me 是 GitLab 登录名；
# GA2 范围是别人的登录名时，指派给自己的议题不碰，空转退出。
# GitLab scoping by assignee (#370, #456). The GitLab test project has one member, so one account checks:
# GA1 with assignee:@me both the ticket assigned to me and the unassigned one get done, and the log resolves @me to the GitLab login;
# GA2 with someone else's login as scope, the ticket assigned to me is left alone and the run exits idle.
#
# 用法 / Usage: SANDPIPE_BIN=<本地构建/local build>/dist/cli.js bash gitlab-a.sh [GA1 GA2]
cd "$(dirname "$0")" && ACC_REPO=${ACC_REPO:-$HOME/dev/sandcastle-gitlab-test} && ACC_ID=GA && . ./lib.sh
export GITLAB_TOKEN; GITLAB_TOKEN=$(grep -E '^GITLAB_TOKEN=' "$ACC_REPO/.sandcastle/.env" | cut -d= -f2-)
ME=$(cd "$ACC_REPO" && glab api user | python3 -c 'import json,sys;print(json.load(sys.stdin)["username"])')

gticket() { # <标题 / title> <文件名 / file> <标签 / label> [--assignee <login>]
  local body; body=$(printf '## 要做什么\n\n新建 `notes/%s.md`，内容只有一行：`%s`。\n\n## 验收标准\n\n- [ ] `notes/%s.md` 存在，内容正好是上面那一行\n\n## Blocked by\n\n无\n' "$2" "$1" "$2")
  (cd "$ACC_REPO" && glab label create -n "$3" -c '#888888' >/dev/null 2>&1
   glab issue create --title "$1" --description "$body" --label "ready-for-agent,Sandcastle,$3" "${@:4}" --yes 2>&1) | grep -oE '(issues|work_items)/[0-9]+' | grep -oE '[0-9]+$'
}
gout() { # <议题号 / number> → "state MR数 合并数" / "state mrCount mergedCount"
  (cd "$ACC_REPO" && s=$(glab issue view "$1" -F json | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])') &&
    m=$(glab mr list --all --source-branch "sandcastle/issue-$1" -F json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(len(d),sum(x["state"]=="merged" for x in d))') && echo "$s $m")
}
run_scope() { # <场景 / scenario> <范围 / scope> [秒 / seconds]
  (cd "$ACC_REPO" && git pull -q --ff-only; exec timeout "${3:-5400}" $(dlx "$ACC_VERSION") run --scope "$2") > "$D/$1.log" 2>&1
}

SCEN=${*:-GA1 GA2}

if [[ " $SCEN " == *" GA1 "* ]]; then
  a=$(gticket "验收 GA1 指派给自己" acc-ga1-me acc-ga1 --assignee "$ME")
  u=$(gticket "验收 GA1 没指派人" acc-ga1-none acc-ga1)
  run_scope ga1 "assignee:@me,label:acc-ga1"
  oa=$(gout "$a"); ou=$(gout "$u"); who=$(grep -c "$ME" "$D/ga1.log")
  ACC_ID=GA1; [[ $oa == closed*" 1 1" && $ou == closed*" 1 1" ]] && [ "$who" -gt 0 ] && verdict ✓ "@me 认出 ${ME}；指派给自己的 #$a 和没指派人的 #$u 各一个 MR 已合并" || verdict ✗ "#$a $oa / #$u $ou who=$who"
fi

if [[ " $SCEN " == *" GA2 "* ]]; then
  t=$(gticket "验收 GA2 指派给自己但范围是别人" acc-ga2 acc-ga2 --assignee "$ME")
  run_scope ga2 "assignee:acc-someone-else,label:acc-ga2" 1800; rc=$?
  o=$(gout "$t"); n=$(grep -cE "#$t([^0-9]|$)" "$D/ga2.log")
  ACC_ID=GA2; [[ $o == opened*" 0 0" ]] && [ "$n" -eq 0 ] && [ "$rc" -ne 124 ] && verdict ✓ "范围是别人时指派给自己的 #$t 没碰，空转退出" || verdict ✗ "#$t $o mentioned=$n rc=$rc"
  (cd "$ACC_REPO" && glab issue close "$t" >/dev/null 2>&1)
fi
