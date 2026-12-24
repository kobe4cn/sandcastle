cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body') 2>/dev/null; }
envline() { # <议题号 / number> -> inspect 的环境行 / the env line of inspect
  local id; id=$(cd "$ACC_REPO" && pnpm dlx "sandpipe@$ACC_VERSION" runs 2>/dev/null | grep -oE "^ *#$1 $1-[0-9]+" | tail -1 | awk '{print $2}')
  (cd "$ACC_REPO" && SANDPIPE_LANG=en pnpm dlx "sandpipe@$ACC_VERSION" inspect "$id") > "$D/inspect-$1.txt" 2>&1
  grep -iE "^ *(env|环境)" "$D/inspect-$1.txt" | tail -1
}
penv() { # <容器 / container> <阶段 / phase>
  podman exec --user 1000 "$1" sh -c 'for p in /proc/[0-9]*; do e=$(tr "\0" "\n" < $p/environ 2>/dev/null); echo "$e" | grep -qx "SANDCASTLE_PHASE='"$2"'" && { echo "$e"; exit 0; }; done; exit 1'
}

# C2 / C3a / C4
c1=$(ticket "Acceptance C probe one (rerun)" "$(drill_body acc_c1r '')"); c2=$(ticket "Acceptance C probe two (rerun)" "$(drill_body acc_c2r '')")
start "$c1,$c2"
until [ -n "$(box "$c1")" ] && [ -n "$(box "$c2")" ] && penv "$(box "$c1")" implement > "$D/env1" 2>/dev/null && penv "$(box "$c2")" implement > "$D/env2" 2>/dev/null; do sleep 5; alive || break; done
b1=$(box "$c1")
net() { podman exec "$b1" sh -c "$1" > /dev/null 2>&1 && echo open || echo blocked; }
px=$(grep -E '^(HTTPS_PROXY|https_proxy)=' "$D/env1" | head -1 | cut -d= -f2-)
{
  echo "box ${b1:+found}"
  echo "direct-domain $(net "curl -sS -m 8 --noproxy '*' https://example.com")"
  echo "direct-ip $(net "curl -sS -m 8 --noproxy '*' https://1.1.1.1")"
  echo "direct-ipv6 $(net "curl -sS -m 8 -6 --noproxy '*' https://[2606:4700:4700::1111]")"
  echo "host-gateway $(net "curl -sS -m 8 --noproxy '*' http://host.containers.internal:22")"
  echo "proxy-other $(net "curl -sS -m 8 -x '$px' https://example.com")"
  echo "proxy-github $(net "curl -sS -m 8 -x '$px' -o /dev/null https://api.github.com")"
} > "$D/net.txt"
ACC_ID=C2; grep -q 'box found' "$D/net.txt" && [ "$(grep -c blocked "$D/net.txt")" = 5 ] && grep -q "proxy-github open" "$D/net.txt" && verdict ✓ "直连域名/IP/IPv6/宿主网关和代理访问非白名单都失败，代理访问 GitHub 正常" || verdict ✗ "$(tr '\n' ' ' < "$D/net.txt")"
u1=$(grep '^DATABASE_URL=' "$D/env1" | cut -d= -f2-); u2=$(grep '^DATABASE_URL=' "$D/env2" | cut -d= -f2-)
svc=$(podman ps --format '{{.Names}}' | grep -E '^sandpipe-svc-.*postgres' | head -1)
cross=$(python3 -c "import sys,urllib.parse as u;a=u.urlsplit(sys.argv[1]);b=u.urlsplit(sys.argv[2]);print(a._replace(netloc=f'{a.username}:{a.password}@localhost:5432',path=b.path).geturl())" "$u1" "$u2" 2>/dev/null)
own=$(python3 -c "import sys,urllib.parse as u;a=u.urlsplit(sys.argv[1]);print(a._replace(netloc=f'{a.username}:{a.password}@localhost:5432').geturl())" "$u1" 2>/dev/null)
podman exec "$svc" psql "$own" -tAc 'select 1' > "$D/pg-own.txt" 2>&1; po=$?
podman exec "$svc" psql "$cross" -tAc 'select 1' > "$D/pg-cross.txt" 2>&1; pc=$?
ACC_ID=C4; [ -n "$u1" ] && [ "$u1" != "$u2" ] && [ $po = 0 ] && [ $pc != 0 ] && verdict ✓ "两议题库和账号不同，c1 能连自己的库，连 c2 的库被拒" || verdict ✗ "u1=${u1:+set} differ=$([ "$u1" != "$u2" ] && echo y) own=$po cross=$pc"
until penv "$(box "$c1")" review > "$D/env-review" 2>/dev/null; do sleep 3; alive || break; done
ACC_ID=C3a; [ -s "$D/env-review" ] && ! grep -qE '^(GH_TOKEN|GITHUB_TOKEN)=.' "$D/env-review" && grep -qE '^CLAUDE_CODE_OAUTH_TOKEN=.' "$D/env-review" && verdict ✓ "评审进程环境里没有 GH_TOKEN（有模型凭据）" || verdict ✗ "review env $(wc -l < "$D/env-review") lines, gh=$(grep -cE '^(GH_TOKEN|GITHUB_TOKEN)=.' "$D/env-review")"
rm -f "$D"/env*  # 含凭据，探测完就删 / holds credentials, delete after probing
finish
