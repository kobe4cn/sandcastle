# #359 验证：minimal 下议题的沙箱里，别的 worktree 的 gitdir（诱饵 decoy-359）应只读、本议题 gitdir 可写，议题照常合并。
# 先用旧版跑当基线（应能写诱饵，证明探针有效），再用修复版跑。
# #359 check: under minimal, in a ticket's sandbox another worktree's gitdir (the decoy-359 decoy) must be read-only and the ticket's own writable, and the ticket merges.
# Run the old version first as a baseline (the decoy should be writable, proving the probe works), then the fixed build.
# 用法 / Usage: ACC_ID=I359-old SANDPIPE_CMD="pnpm dlx --package sandpipe@0.3.23 sandpipe" bash scripts/acceptance/i359.sh
. "$(dirname "$0")/lib.sh"
G=$ACC_REPO/.git/worktrees
[ -d "$G/decoy-359" ] || (cd "$ACC_REPO" && git worktree add -q -b decoy-359 .sandcastle/worktrees/decoy-359 origin/main)
a=$(ticket "Acceptance #359 $ACC_ID" "$(small_body "anchor_${ACC_ID//[^a-z0-9]/}" '`def anchor() -> str` returning "a".' '`anchor() == "a"`' "test_anchor_${ACC_ID//[^a-z0-9]/}.py")")
echo "ticket $a" >> "$D/run.log"
(cd "$ACC_REPO" && SANDCASTLE_ONLY=$a exec timeout 5400 $SANDPIPE_CMD run) >> "$D/run.log" 2>&1 &
echo $! > "$D/run.pid"
i=0; c=; until [ -n "$c" ]; do c=$(box "$a"); sleep 2; i=$((i+2)); [ $i -ge 2400 ] && break; done
probe() { podman exec "$c" touch "$1" >/dev/null 2>&1 && { podman exec "$c" rm -f "$1"; echo WROTE; } || echo DENIED; }
decoy=$(probe "$G/decoy-359/probe-359")
own=$(probe "$G/sandcastle-issue-$a/probe-359")
podman inspect "$c" --format '{{range .Mounts}}{{.Destination}} {{.RW}}{{"\n"}}{{end}}' 2>/dev/null | grep "^$G" > "$D/mounts.txt"
finish 5400
o=$(outcome "$a")
echo "#$a decoy=$decoy own=$own worktrees-mounts=$(wc -l < "$D/mounts.txt" | tr -d ' ') [$o]"
