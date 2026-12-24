# 第十六批：短时压测（#372 S2）。30 个互不相干的小议题一次放进去，maxParallel 4，一个控制进程跑完；
# 每分钟采样控制进程（含子进程）的内存、控制进程打开的文件数、GitHub API 剩余额度、在跑的沙箱数。
# S2 全部 30 个各一个 PR 已合并；内存后四分之一的均值不超过前四分之一的 1.5 倍（没有持续上涨）；文件数峰值 < 1000；
# REST 与 GraphQL 剩余额度最低都 > 500。
# Batch 16: short soak (#372 S2). 30 unrelated small tickets at once, maxParallel 4, one controller runs them all;
# every minute samples the controller tree's memory, the controller's open files, the GitHub API quota left, and running sandboxes.
# S2 all 30 have one merged PR each; mean memory over the last quarter is at most 1.5x the first quarter (no steady growth);
# peak open files < 1000; lowest REST and GraphQL quota left both > 500.
#
# 用法 / Usage: ACC_VERSION=<版本/version> bash batch16.sh   （或 / or SANDPIPE_BIN=<本地构建/local build>/dist/cli.js）
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
N=${ACC_S2_N:-30}
CFG=$ACC_REPO/.sandcastle/sandcastle.config.ts
PATCH='s/maxParallel: 2,/maxParallel: 4,/'
grep -q "maxParallel: 2," "$CFG" || { echo "配置不是预期的样子，不改 / config not as expected"; exit 1; }
sed -i '' "$PATCH" "$CFG"
trap '(cd "$ACC_REPO" && git checkout -- .sandcastle/sandcastle.config.ts)' EXIT

(cd "$ACC_REPO" && gh label create acc-s2 --color 888888 --force >/dev/null 2>&1)
: > "$D/tickets"
# 文件名带本轮时间戳：前几轮的 acc_s2_NN 已在 main 上，同名议题会「没有改动、不开 PR」。
# File names carry this run's timestamp: earlier runs' acc_s2_NN are already on main, and same-named tickets end "no changes, no PR".
RUN=$(date +%m%d%H%M)
for i in $(seq -w 1 "$N"); do ticket "Acceptance S2 soak $RUN-$i" "$(drill_body "acc_s2_${RUN}_$i" '')" --label acc-s2 >> "$D/tickets"; done

# 开跑前已有的容器（别的会话的）不算进合计。 / Containers that exist before the run (other sessions') stay out of the totals.
podman ps -a --format '{{.Names}}' > "$D/preexisting"
t0=$(date +%s)
(cd "$ACC_REPO" && git pull -q --ff-only; exec timeout 14400 $(dlx "$ACC_VERSION") run --scope label:acc-s2) > "$D/run.log" 2>&1 &
echo $! > "$D/run.pid"

# 采样 / Sampling: 秒 / secs, RSS(KB), 打开文件数 / open files, REST 剩余 / left, GraphQL 剩余 / left, 沙箱数 / sandboxes
rss() { local s=0 p; for p in $(tree "$1"); do s=$((s + $(ps -o rss= -p "$p" 2>/dev/null || echo 0))); done; echo $s; }
# 沙箱和服务容器的 CPU / 内存（#475 校准每槽资源）：逐容器原样记进 stats，samples 里放合计；再记 Podman 虚拟机的 1 分钟负载和可用内存。
# Sandbox and service container CPU / memory (#475 calibrates per-slot resources): each container goes raw into stats, totals into samples; plus the Podman VM's 1-minute load and available memory.
boxstats() {
  podman stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' 2>/dev/null | grep -E '^(sandcastle-|sandpipe-)' | awk 'NR==FNR{x[$1];next} !($1 in x)' "$D/preexisting" - | sed "s/^/$1 /" | tee -a "$D/stats" |
    python3 -c 'import sys,re
u={"B":1,"kB":1e3,"KB":1e3,"MB":1e6,"GB":1e9,"KiB":1024,"MiB":2**20,"GiB":2**30}
c=m=0
for l in sys.stdin:
  f=l.split(); c+=float(f[2].rstrip("%")); n=re.match(r"([\d.]+)(\D+)",f[3]); m+=float(n[1])*u.get(n[2],1)
print(round(c), round(m/2**20))'
}
vm() { podman machine ssh 'read l _ < /proc/loadavg; a=$(awk "/MemAvailable/{print int(\$2/1024)}" /proc/meminfo); echo $l $a' 2>/dev/null || echo "? ?"; }
echo "secs rss_kb fds rest graphql boxes box_cpu_pct box_mem_mb vm_load1 vm_avail_mb" > "$D/samples"
# 议题全关了就收掉控制进程，不等空转退出。 / Once every ticket is closed, stop the controller instead of waiting for the idle exit.
while alive; do
  [ "$(cd "$ACC_REPO" && gh issue list --label acc-s2 --state open --json number --jq length 2>/dev/null)" = 0 ] && { kill_ctl; break; }
  c=$(ctl)
  if [ -n "$c" ]; then
    q=$(gh api rate_limit --jq '"\(.resources.core.remaining) \(.resources.graphql.remaining)"' 2>/dev/null)
    s=$(( $(date +%s) - t0 )); echo "$s $(rss "$c") $(lsof -p "$c" 2>/dev/null | wc -l | tr -d ' ') ${q:-? ?} $(podman ps --format '{{.Names}}' | grep -vxFf "$D/preexisting" | grep -c '^sandcastle-') $(boxstats "$s") $(vm)" >> "$D/samples"
  fi
  sleep 60
done
secs=$(( $(date +%s) - t0 ))

# gh 撞限流时 outcome 是空的：最多重试 5 次，免得把合并了的议题算成没做。 / outcome is empty when gh hits a rate limit: retry up to 5 times so merged tickets aren't counted as undone.
done_n=0; for t in $(cat "$D/tickets"); do
  for k in 1 2 3 4 5; do o=$(outcome "$t"); [ -n "$o" ] && break; sleep 60; done
  [[ $o == CLOSED*" 1 1" ]] && done_n=$((done_n + 1))
done
read -r growth fdmax restmin gqlmin rssmax < <(python3 - "$D/samples" <<'EOF'
import sys
rows=[l.split() for l in open(sys.argv[1]).read().splitlines()[1:]]
rows=[r for r in rows if r[1].isdigit()]
rss=[int(r[1]) for r in rows]; q=max(1,len(rss)//4)
num=lambda i:[int(r[i]) for r in rows if r[i].isdigit()]
print(round(sum(rss[-q:])/q/(sum(rss[:q])/q),2), max(num(2)), min(num(3)), min(num(4)), max(rss)//1024)
c,m,a=num(6),num(7),num(9)
open(sys.argv[1]+".peak","w").write(f"box_cpu_pct_max={max(c,default=0)} box_mem_mb_max={max(m,default=0)} vm_avail_mb_min={min(a,default=0)}\n")
EOF
)
ACC_ID=S2; [ "$done_n" -eq "$N" ] && python3 -c "import sys;sys.exit(0 if $growth<=1.5 else 1)" && [ "$fdmax" -lt 1000 ] && [ "$restmin" -gt 500 ] && [ "$gqlmin" -gt 500 ] \
  && verdict ✓ "$N 个全部合并，用时 $((secs / 60)) 分钟；内存峰值 ${rssmax}MB、后段/前段 ${growth}；文件数峰值 $fdmax；API 剩余最低 REST $restmin / GraphQL $gqlmin" \
  || verdict ✗ "done=$done_n/$N growth=$growth fdmax=$fdmax rest=$restmin gql=$gqlmin rssmax=${rssmax}MB secs=$secs"
cat "$D/samples.peak"
