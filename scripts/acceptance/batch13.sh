# 第十三批：长时间运行（L1）。一个控制进程连续跑几个小时：先建好 12 个不带标签的议题，之后每 20 分钟给 2 个打上标签「投喂」，
# maxIdlePolls 临时调到 40（两次投喂之间不会空转退出）。每分钟采样本仓库沙箱数、测试服务容器数、控制进程内存和打开的文件数、worktree 数。
# 期望：12 个都只开一个 PR 且已合并；内存和文件数不持续上涨；结束后沙箱、服务容器、worktree 都回到开始时的数量。
# Batch 13: long-running (L1). One controller runs for hours: 12 unlabelled tickets are created up front, then 2 get labels every 20 minutes ("feeding");
# maxIdlePolls is temporarily 40 so it doesn't idle out between feeds. Every minute it samples the repo's sandboxes, test service containers, controller memory and open files, and worktrees.
# Expect: all 12 have exactly one merged PR; memory and open files don't keep growing; afterwards sandboxes, service containers and worktrees are back to their starting counts.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
CFG=$ACC_REPO/.sandcastle/sandcastle.config.ts
grep -q "maxIdlePolls: 3," "$CFG" || { echo "L1 配置里没有 maxIdlePolls: 3，不改 / maxIdlePolls: 3 not found, leaving config alone"; exit 1; }
sed -i '' 's/maxIdlePolls: 3,/maxIdlePolls: 40,/' "$CFG"
trap '(cd "$ACC_REPO" && git checkout -- .sandcastle/sandcastle.config.ts)' EXIT

ours() { for c in $(podman ps --format '{{.Names}}' | grep '^sandcastle-'); do podman inspect "$c" --format '{{range .Mounts}}{{.Source}}={{.Destination}}{{"\n"}}{{end}}' | grep -q "^$ACC_REPO/.sandcastle/worktrees/.*=/home/agent/workspace$" && echo "$c"; done; }
svcs() { podman ps -a --format '{{.Names}}' | grep -c '^sandpipe-svc-'; }
wts() { (cd "$ACC_REPO" && git worktree list | wc -l | tr -d ' '); }
svc0=$(svcs); wt0=$(wts)

# 新建议题时不打标签，控制进程看不到；投喂时再加上。 / Tickets are created unlabelled so the controller can't see them; feeding adds the labels.
LABELS=()
nums=(); for k in $(seq 1 12); do nums+=("$(ticket "Acceptance L1 long run $k" "$(drill_body "acc_l1_$k" '')")"); done
all=$(IFS=,; echo "${nums[*]}")
t0=$(date +%s)
(cd "$ACC_REPO" && SANDCASTLE_ONLY=$all exec timeout 21600 $(dlx "$ACC_VERSION") run) >> "$D/run.log" 2>&1 &
echo $! > "$D/run.pid"

feed() { local n; for n in "$@"; do (cd "$ACC_REPO" && gh issue edit "$n" --add-label ready-for-agent --add-label Sandcastle >/dev/null); echo "$(date +%T) feed #$n" >> "$D/samples.txt"; done; }
sample() {
  local p r f; p=$(ctl); r=; f=
  [ -n "$p" ] && { r=$(ps -o rss= -p "$p" 2>/dev/null | tr -d ' '); f=$(lsof -p "$p" 2>/dev/null | wc -l | tr -d ' '); }
  echo "$(date +%T) boxes=$(ours | wc -l | tr -d ' ') svcs=$(svcs) rss_kb=${r:-?} fds=${f:-?} wts=$(wts)" >> "$D/samples.txt"
}
i=0; last=-1200
while alive; do
  now=$(date +%s)
  if [ $i -lt 12 ] && [ $((now - last)) -ge 1200 ]; then feed "${nums[$i]}" "${nums[$((i + 1))]}"; i=$((i + 2)); last=$now; fi
  sample; sleep 60
done
t1=$(date +%s); sleep 10
left=$(ours | wc -l | tr -d ' '); svc1=$(svcs); wt1=$(wts)

ok=0; bad=
for n in "${nums[@]}"; do o=$(outcome "$n"); echo "#$n $o" >> "$D/outcomes.txt"; [[ $o == CLOSED*" 1 1" ]] && ok=$((ok + 1)) || bad="$bad #$n[$o]"; done
# 内存、文件数：前 1/4 采样的最大值对比后 1/4 的最大值。 / Memory and open files: max over the first quarter of samples vs. max over the last quarter.
q() { grep -oE "$1=[0-9]+" "$D/samples.txt" | cut -d= -f2 | awk -v part="$2" '{a[NR]=$1} END {n=NR; q=int(n/4); if (q<1) q=1; m=0; s=(part=="head")?1:n-q+1; e=(part=="head")?q:n; for (i=s;i<=e;i++) if (a[i]>m) m=a[i]; print m}'; }
rh=$(( $(q rss_kb head) / 1024 )); rt=$(( $(q rss_kb tail) / 1024 )); fh=$(q fds head); ft=$(q fds tail)
mins=$(( (t1 - t0) / 60 ))
ACC_ID=L1; [ "$ok" = 12 ] && [ "$left" = 0 ] && [ "$svc1" -le "$svc0" ] && [ "$wt1" -le "$wt0" ] && [ "$rt" -le $((rh * 2 + 50)) ] && [ "$ft" -le $((fh + 100)) ] \
  && verdict ✓ "一个控制进程连续跑 ${mins} 分钟，分 6 次投喂的 12 个议题全部合并（各 1 个 PR）；内存前段峰值 ${rh}MB、后段 ${rt}MB，打开文件数 ${fh}→${ft}；结束后无残留沙箱，服务容器 ${svc0}→${svc1}、worktree ${wt0}→${wt1}" \
  || verdict ✗ "ok=$ok left=$left svcs=${svc0}→${svc1} wts=${wt0}→${wt1} rss=${rh}→${rt}MB fds=${fh}→${ft} mins=$mins$bad"
