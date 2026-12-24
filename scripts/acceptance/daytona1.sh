# Daytona 批：G2r enforce 资源项启动前拒绝、G2 正常议题、G3 宿主进程被杀后旧远端沙箱被回收、不重复开 PR。
# Daytona batch: G2r enforce resources refused at startup, G2 a normal ticket, G3 the old remote sandbox reclaimed after the host process is killed, no duplicate PR.
ACC_REPO=${ACC_REPO:-$HOME/dev/sandcastle-acceptance-daytona}
ACC_DLX_PKGS=${ACC_DLX_PKGS-@daytona/sdk@0.234.1}
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
cfg=$ACC_REPO/.sandcastle/sandcastle.config.ts; cp "$cfg" "$D/cfg.bak"
cp "${ENFORCE_CFG:-/tmp/acc-daytona-enforce.ts}" "$cfg"
(cd "$ACC_REPO" && SANDCASTLE_ONLY=999999 timeout 300 $(dlx "$ACC_VERSION") run) > "$D/enforce.log" 2>&1; e=$?
cp "$D/cfg.bak" "$cfg"
ACC_ID=G2r; [ "$e" != 0 ] && grep -qiE "unverified|未验证" "$D/enforce.log" && verdict ✓ "enforce 资源项在 Daytona 上启动前拒绝（退出码 $e）" || verdict ✗ "exit=$e"

n=$(ticket "Acceptance G2 daytona normal" "$(drill_body acc_g2_${ACC_VERSION//./_} '')")
start "$n"; finish; o=$(outcome "$n")
ACC_ID=G2; [[ $o == CLOSED*" 1 1" ]] && verdict ✓ "#$n Daytona 上一个 PR 已合并" || verdict ✗ "#$n $o"

n=$(ticket "Acceptance G3 daytona host killed" "$(drill_body acc_g3_${ACC_VERSION//./_} '')")
start "$n"; k=no
if waitfor "^\[implement-$n-" 2400; then sleep 45; kill_ctl; k=yes; echo "--- G3 #$n host killed $(date +%T)" >> "$D/run.log"; fi
start "$n"; finish; o=$(outcome "$n")
ACC_ID=G3; [ $k = yes ] && grep -qE "🧹 (删掉了本仓库上次运行留下的 [1-9]|Deleted [1-9])" "$D/run.log" && [[ $o == CLOSED*" 1 1" ]] && verdict ✓ "#$n 宿主进程被杀后重启回收了旧远端沙箱，一个 PR 已合并" || verdict ✗ "#$n killed=$k reaped=$(grep -c '🧹' "$D/run.log") $o"
