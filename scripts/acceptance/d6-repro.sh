# D6 复现：实现中 kill -9 后，分别用同版本和上一版本续跑，续跑前记下 worktree 里 .venv 的状态。
# D6 repro: kill -9 mid-implement, then resume on the same and on the previous version, recording the worktree's .venv state before each resume.
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
snap() { # <议题号 / number> <标签 / tag>
  local w=$ACC_REPO/.sandcastle/worktrees/sandcastle-issue-$1
  { echo "== $2 $(date +%T)"; ls -la "$w/.venv" 2>&1 | head -8; cat "$w/.venv/pyvenv.cfg" 2>&1 | head -5; ls "$w/.venv/CACHEDIR.TAG" 2>&1; git -C "$w" status --porcelain 2>&1 | head -5; } >> "$D/snap-$1.txt"
}
one() { # <续跑版本 / resume version>
  local n; n=$(ticket "Acceptance D6 repro resume on $1" "$(drill_body "acc_d6r${1//./}" '')")
  start "$n"
  if waitfor "^\[implement-$n" 1800; then sleep 30; snap "$n" after-kill-pre; kill_ctl; snap "$n" after-kill; fi
  mv "$D/run.log" "$D/run-$n-a.log"
  start "$n" "$1"; finish; mv "$D/run.log" "$D/run-$n-b.log"
  echo "$1 #$n $(outcome "$n") install-fail=$(grep -c 'Dependency install failed' "$D/run-$n-b.log")"
}
for v in ${*:-0.3.21 0.3.20}; do one "$v"; done
