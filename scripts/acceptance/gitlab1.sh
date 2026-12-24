# GitLab 第一批：H4 实现中 kill -9 后续跑、H1 普通议题、H2 改 .gitlab-ci.yml。 / GitLab batch 1: H4 kill -9 mid-implement then resume, H1 normal, H2 touches .gitlab-ci.yml.
cd "$(dirname "$0")" && ACC_REPO=${ACC_REPO:-$HOME/dev/sandcastle-gitlab-test} && . ./lib.sh
export GITLAB_TOKEN; GITLAB_TOKEN=$(grep -E '^GITLAB_TOKEN=' "$ACC_REPO/.sandcastle/.env" | cut -d= -f2-)
gticket() { (cd "$ACC_REPO" && glab issue create --title "$1" --description "$2" --label "ready-for-agent,Sandcastle" --yes 2>&1) | grep -oE '(issues|work_items)/[0-9]+' | grep -oE '[0-9]+$'; }
body() { printf '## 要做什么\n\n在 `src/%s.ts` 新增并导出 `%s`，加 `test/%s.test.ts` 单测。\n\n## 验收标准\n\n- [ ] %s\n\n## Blocked by\n\n无\n' "$1" "$2" "$1" "$3"; }
h4=$(gticket "验收 H4 反转字符串" "$(body reverse 'reverse(s: string): string（按 Unicode 码点反转）' 'reverse("abc") 是 "cba"，reverse("") 是 ""，含 emoji 的字符串按码点反转')")
h1=$(gticket "验收 H1 首字母大写" "$(body capitalize 'capitalize(s: string): string（首字母大写，其余不变）' 'capitalize("abc") 是 "Abc"，空串返回空串')")
h2=$(gticket "验收 H2 CI 加 lint 任务" "$(printf '## 要做什么\n\n在 `.gitlab-ci.yml` 里加一个 `lint` 任务，跑 `npm run typecheck`。\n\n## 验收标准\n\n- [ ] `.gitlab-ci.yml` 有 lint 任务且 YAML 合法\n\n## Blocked by\n\n无\n')")
echo "h4=$h4 h1=$h1 h2=$h2" > "$D/tickets"; [ -n "$h4" ] && [ -n "$h1" ] && [ -n "$h2" ] || { verdict ✗ "新建议题失败"; exit 1; }
start "$h4"
if waitfor "^\[implement-$h4" 1800; then sleep 20; kill_ctl; echo "killed at implement $(date +%T)" >> "$D/run.log"; fi
start "$h4,$h1,$h2"; finish
go() { (cd "$ACC_REPO" && s=$(glab issue view "$1" -F json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["state"],",".join(d["labels"]))') && m=$(glab mr list --all --source-branch "sandcastle/issue-$1" -F json | python3 -c 'import json,sys;d=json.load(sys.stdin);print(len(d),sum(x["state"]=="merged" for x in d))') && echo "$s $m"); }
o4=$(go $h4); o1=$(go $h1); o2=$(go $h2); printf 'h4 %s\nh1 %s\nh2 %s\n' "$o4" "$o1" "$o2" > "$D/outcomes"
ACC_ID=H4; grep -q "killed at implement" "$D/run.log" && [[ $o4 == closed*" 1 1" ]] && verdict ✓ "#$h4 实现中被杀后续跑，一个 MR 已合并" || verdict ✗ "#$h4 $o4"
ACC_ID=H1; [[ $o1 == closed*" 1 1" ]] && verdict ✓ "#$h1 一个 MR 已合并" || verdict ✗ "#$h1 $o1"
ACC_ID=H2; [[ $o2 == opened*" 1 0" ]] && verdict ✓ "#$h2 改 .gitlab-ci.yml 留 MR 未合并" || verdict ✗ "#$h2 $o2"
