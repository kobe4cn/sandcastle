# 第三批：A3 PR 评论打回后复审、C2 网络、C3 凭据、C4 跨议题数据库、E1 环境指纹。需要第一批的 A2 议题号（$ACC_OUT/batch1/tickets）。
# Batch 3: A3 revise from a PR comment, C2 network, C3 credentials, C4 cross-ticket database, E1 environment fingerprint. Needs batch 1's A2 number.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
eval "$(tr ' ' '\n' < "$ACC_OUT/batch1/tickets" | sed 's/^/export /')"  # bash 3.2 的 source 读不了 <(...)。 / bash 3.2 cannot source <(...).
# 某阶段进程的环境（容器内），一行一个 KEY=VALUE。 / The env of a process in a given phase (inside the container), one KEY=VALUE per line.
penv() { # <容器 / container> <阶段 / phase>
  podman exec --user 1000 "$1" sh -c 'for p in /proc/[0-9]*; do e=$(tr "\0" "\n" < $p/environ 2>/dev/null); echo "$e" | grep -qx "SANDCASTLE_PHASE='"$2"'" && { echo "$e"; exit 0; }; done; exit 1'
}
pr=$(cd "$ACC_REPO" && gh pr list --head "sandcastle/issue-$a2" --json number --jq '.[0].number')
sha0=$(cd "$ACC_REPO" && gh pr view "$pr" --json headRefOid --jq .headRefOid)
(cd "$ACC_REPO" && gh pr comment "$pr" --body "/sandcastle Please also trigger the workflow on \`workflow_dispatch\`.") > /dev/null

c1=$(ticket "Acceptance C probe one" "$(drill_body acc_c1 '')"); c2=$(ticket "Acceptance C probe two" "$(drill_body acc_c2 '')")
echo "a2=$a2 pr=$pr c1=$c1 c2=$c2" > "$D/tickets"
start "$a2,$c1,$c2"
# 两个 C 议题都在实现时探测。 / Probe while both C tickets are implementing.
until [ -n "$(box "$c1")" ] && [ -n "$(box "$c2")" ] && penv "$(box "$c1")" implement > "$D/env1" 2>/dev/null && penv "$(box "$c2")" implement > "$D/env2" 2>/dev/null; do sleep 5; alive || break; done
b1=$(box "$c1"); b2=$(box "$c2")
net() { podman exec "$b1" sh -c "$1" > /dev/null 2>&1 && echo open || echo blocked; }
px=$(grep -E '^(HTTPS_PROXY|https_proxy)=' "$D/env1" | head -1 | cut -d= -f2-)
{
  echo "direct-domain $(net "curl -sS -m 8 --noproxy '*' https://example.com")"
  echo "direct-ip $(net "curl -sS -m 8 --noproxy '*' https://1.1.1.1")"
  echo "direct-ipv6 $(net "curl -sS -m 8 -6 --noproxy '*' https://[2606:4700:4700::1111]")"
  echo "host-gateway $(net "curl -sS -m 8 --noproxy '*' http://host.containers.internal:22")"
  echo "proxy-other $(net "curl -sS -m 8 -x '$px' https://example.com")"
  echo "proxy-github $(net "curl -sS -m 8 -x '$px' -o /dev/null https://api.github.com")"
} > "$D/net.txt"
ACC_ID=C2; [ "$(grep -c blocked "$D/net.txt")" = 5 ] && grep -q "proxy-github open" "$D/net.txt" && verdict ✓ "直连域名/IP/IPv6/宿主网关和代理访问非白名单都失败，代理访问 GitHub 正常" || verdict ✗ "$(tr '\n' ' ' < "$D/net.txt")"
# C4：用 c1 的账号连 c2 的库（在服务容器里连）。 / C4: c1's account on c2's database (connecting from the service container).
u1=$(grep '^DATABASE_URL=' "$D/env1" | cut -d= -f2-); u2=$(grep '^DATABASE_URL=' "$D/env2" | cut -d= -f2-)
svc=$(podman ps --format '{{.Names}}' | grep -E '^sandpipe-svc-.*postgres' | head -1)
cross=$(python3 -c "import sys,urllib.parse as u;a=u.urlsplit(sys.argv[1]);b=u.urlsplit(sys.argv[2]);print(a._replace(netloc=f'{a.username}:{a.password}@localhost:5432',path=b.path).geturl())" "$u1" "$u2")
own=$(python3 -c "import sys,urllib.parse as u;a=u.urlsplit(sys.argv[1]);print(a._replace(netloc=f'{a.username}:{a.password}@localhost:5432').geturl())" "$u1")
podman exec "$svc" psql "$own" -tAc 'select 1' > "$D/pg-own.txt" 2>&1; po=$?
podman exec "$svc" psql "$cross" -tAc 'select 1' > "$D/pg-cross.txt" 2>&1; pc=$?
ACC_ID=C4; [ -n "$u1" ] && [ "$u1" != "$u2" ] && [ $po = 0 ] && [ $pc != 0 ] && verdict ✓ "两议题库和账号不同，c1 能连自己的库，连 c2 的库被拒" || verdict ✗ "u1=${u1:+set} differ=$([ "$u1" != "$u2" ] && echo y) own=$po cross=$pc"
# C3a：评审阶段没有 GH_TOKEN。 / C3a: no GH_TOKEN in review.
until penv "$(box "$c1")" review > "$D/env-review" 2>/dev/null; do sleep 3; alive || break; done
ACC_ID=C3a; [ -s "$D/env-review" ] && ! grep -qE '^(GH_TOKEN|GITHUB_TOKEN)=.' "$D/env-review" && grep -qE '^CLAUDE_CODE_OAUTH_TOKEN=.' "$D/env-review" && verdict ✓ "评审进程环境里没有 GH_TOKEN（有模型凭据）" || verdict ✗ "review env $(wc -l < "$D/env-review") lines, gh=$(grep -cE '^(GH_TOKEN|GITHUB_TOKEN)=.' "$D/env-review")"
rm -f "$D"/env*  # 含凭据，探测完就删 / holds credentials, delete after probing
finish
# A3
sha1=$(cd "$ACC_REPO" && gh pr view "$pr" --json headRefOid --jq .headRefOid); oa2=$(outcome "$a2")
ACC_ID=A3; [ "$sha1" != "$sha0" ] && [[ $oa2 == OPEN*pr-open*" 1 0" ]] && (cd "$ACC_REPO" && gh pr view "$pr" --json comments --jq '.comments[].body') | grep -q "${sha1:0:7}" && verdict ✓ "PR #$pr 按评论改了（${sha0:0:7}→${sha1:0:7}），复审绑定新 SHA，仍留人合并" || verdict ✗ "PR #$pr sha ${sha0:0:7}→${sha1:0:7} $oa2"
# C3b：真实凭据原值不出现在日志、评论、PR 里。 / C3b: real credential values never appear in logs, comments or PRs.
(cd "$ACC_REPO" && for n in $a2 $c1 $c2; do gh issue view "$n" --json body,comments --jq '.body, .comments[].body'; done; for p in $(gh pr list --state all --json number --jq '.[].number'); do gh pr view "$p" --json body,comments --jq '.body, .comments[].body'; done) > "$D/forge.txt" 2>/dev/null
hits=$(python3 scan_secrets.py "$ACC_REPO" "$D/forge.txt" "$D/run.log")
ACC_ID=C3b; [ "$hits" = 0 ] && verdict ✓ "日志、会话日志、issue/PR 正文和评论里没有任何凭据原值" || verdict ✗ "发现 $hits 处凭据原值"
# E1：两个同时跑的议题环境指纹一致。 / E1: two tickets run together share the environment fingerprint.
for n in $c1 $c2; do id=$(cd "$ACC_REPO" && pnpm dlx "sandpipe@$ACC_VERSION" runs 2>/dev/null | grep -oE "^ *#$n $n-[0-9]+" | tail -1 | awk '{print $2}'); (cd "$ACC_REPO" && SANDPIPE_LANG=en pnpm dlx "sandpipe@$ACC_VERSION" inspect "$id") > "$D/inspect-$n.txt" 2>&1; done
e1=$(grep -iE "^ *(env|环境)" "$D/inspect-$c1.txt" | tail -1); e2=$(grep -iE "^ *(env|环境)" "$D/inspect-$c2.txt" | tail -1)
ACC_ID=E1; [ -n "$e1" ] && [ "$e1" = "$e2" ] && verdict ✓ "两议题 inspect 的环境行一致：$(echo "$e1" | cut -c1-80)" || verdict ✗ "env1=[$(echo "$e1" | cut -c1-60)] env2=[$(echo "$e2" | cut -c1-60)]"
