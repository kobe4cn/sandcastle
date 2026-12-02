# GitLab H3：在 H2 留下的 MR 上评论 /sandcastle 打回，新提交后复审绑定新 SHA。 / GitLab H3: send back H2's open MR with a /sandcastle comment; after the new commit the re-review binds the new SHA.
cd "$(dirname "$0")" && ACC_REPO=${ACC_REPO:-$HOME/dev/sandcastle-gitlab-test} && ACC_ID=H3 && . ./lib.sh
export GITLAB_TOKEN; GITLAB_TOKEN=$(grep -E '^GITLAB_TOKEN=' "$ACC_REPO/.sandcastle/.env" | cut -d= -f2-)
n=${H3_ISSUE:-12}
sha() { (cd "$ACC_REPO" && glab mr view "sandcastle/issue-$n" -F json | python3 -c 'import json,sys;print(json.load(sys.stdin)["sha"])'); }
sha0=$(sha); [ -n "$sha0" ] || { verdict ✗ "#$n 没有打开的 MR"; exit 1; }
(cd "$ACC_REPO" && glab mr note "sandcastle/issue-$n" -m "/sandcastle Please also add a comment line above the cache block explaining that it caches npm downloads.") > /dev/null
start "$n"; finish
sha1=$(sha)
notes=$( (cd "$ACC_REPO" && glab issue view "$n" --comments 2>/dev/null; glab mr view "sandcastle/issue-$n" --comments 2>/dev/null) )
bound=$(echo "$notes" | grep -c "reviewed@${sha1}")
echo "sha ${sha0:0:7}->${sha1:0:7} bound=$bound" > "$D/outcome"
[ "$sha1" != "$sha0" ] && [ "$bound" -gt 0 ] && verdict ✓ "#$n MR 按评论改了（${sha0:0:7}→${sha1:0:7}），复审绑定新 SHA（$ACC_VERSION）" || verdict ✗ "#$n sha ${sha0:0:7}→${sha1:0:7} bound=$bound"
