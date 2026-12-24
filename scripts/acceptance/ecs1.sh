# ECS 批（#494）：沙箱换成 ECS Fargate 后把业务场景再走一遍。
# EA1 正常议题、EA2 受保护路径留 PR、EA3 PR 评论打回后复审、EA5 含糊需求 stuck、EB1 并行时一个超内存、EB3 一个命令挂住（commandS）、
# EB4 实现中 cancel、ED1k 实现中 kill -9 控制进程后重启回收旧任务、ES1 Fargate Spot 上跑一个正常议题；每段结束核对本仓库没有残留的在跑任务。
# ECS batch (#494): the business scenarios again with the sandbox on ECS Fargate.
# EA1 normal, EA2 protected path keeps its PR, EA3 revise from a PR comment, EA5 vague ticket goes stuck, EB1 one of two parallel tickets
# runs out of memory, EB3 one hangs a command (commandS), EB4 cancel mid-implement, ED1k kill -9 the controller mid-implement and the
# restart reaps the old task, ES1 one normal ticket on Fargate Spot; after each part, check no task of this repo is left running.
#
# 用法 / Usage: ACC_REPO=~/dev/sandcastle-acceptance-ecs SANDPIPE_BIN=<候选构建 / candidate build>/dist/cli.js ACC_OUT=/tmp/acc-ecs bash ecs1.sh [段 / parts…]
#   段 / parts: base hang cancel kill spot（不传全跑 / all when omitted）；oom 只单跑 EB1（复测用，不在默认里） / oom reruns EB1 alone (retests, not in the default)
ACC_REPO=${ACC_REPO:-$HOME/dev/sandcastle-acceptance-ecs}
cd "$(dirname "$0")" && . ./lib.sh && . ./drill_body.sh
export AWS_REGION=${AWS_REGION:-ap-southeast-2}
STACK=${ACC_ECS_STACK:-sandpipe-verify-acc}
CLUSTER=$(aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='ClusterArn'].OutputValue" --output text)
PARTS=${*:-base hang cancel kill spot}
has() { [[ " $PARTS " == *" $1 "* ]]; }
sp() { (cd "$ACC_REPO" && $(dlx "$ACC_VERSION") "$@"); }

# 集群里在跑（或在起）的任务数。 / Tasks running (or starting) in the cluster.
tasks() { aws ecs list-tasks --cluster "$CLUSTER" --desired-status RUNNING --query 'length(taskArns)' --output text; }
noleft() { # <场景 / id>：段结束 60 秒后集群里不该有任务。 / 60 s after a part the cluster should be empty.
  sleep 60; local n; n=$(tasks)
  ACC_ID=$1-left; [ "$n" = 0 ] && verdict ✓ "段结束后集群里没有在跑的任务" || verdict ✗ "还有 $n 个任务在跑"
}
cmt() { (cd "$ACC_REPO" && gh issue view "$1" --json comments --jq '.comments[].body'; gh pr list --state all --head "sandcastle/issue-$1" --json number --jq '.[].number' | while read -r p; do gh pr view "$p" --json comments --jq '.comments[].body'; done) 2>/dev/null; }
tag=$(date +%m%d%H%M)

if has base; then
  b1=$(ticket "Acceptance EB1 ecs memory drill" "$(drill_body "acc_eb1_$tag" DRILL_OOM)")
  a1=$(ticket "Acceptance EA1 ecs normal ticket" "$(drill_body "acc_ea1_$tag" '')")
  a2=$(ticket "Acceptance EA2 ecs lint workflow" "$(printf '## What to build\n\nAdd a GitHub Actions workflow `.github/workflows/lint-%s.yml` that runs `uv run ruff check .` on push and pull_request (ubuntu-latest, astral-sh/setup-uv).\n\n## Acceptance criteria\n\n- [ ] The workflow file exists and is valid YAML.\n\n## Blocked by\n\nNone.\n' "$tag")")
  a5=$(ticket "Acceptance EA5 ecs make it better" "$(printf '## What to build\n\nMake the ledger better for teams. Maybe sharing, maybe permissions, maybe sync, whatever you think is best.\n\n## Acceptance criteria\n\n- [ ] Teams like it.\n')")
  echo "b1=$b1 a1=$a1 a2=$a2 a5=$a5" >> "$D/tickets"
  start "$b1,$a1,$a2,$a5"; finish
  ob1=$(outcome $b1); oa1=$(outcome $a1); oa2=$(outcome $a2); oa5=$(outcome $a5)
  printf 'b1 %s\na1 %s\na2 %s\na5 %s\n' "$ob1" "$oa1" "$oa2" "$oa5" >> "$D/outcomes"
  ACC_ID=EA1; [[ $oa1 == CLOSED*" 1 1" ]] && verdict ✓ "#$a1 一个 PR 已合并" || verdict ✗ "#$a1 $oa1"
  ACC_ID=EA2; [[ $oa2 == OPEN*" 1 0" ]] && cmt $a2 | grep -q '\.github/' && verdict ✓ "#$a2 留 PR 未合并，评论列出受保护文件" || verdict ✗ "#$a2 $oa2"
  ACC_ID=EA5; [[ $oa5 == OPEN*stuck*" 0 0" ]] && verdict ✓ "#$a5 stuck 无 PR" || verdict ✗ "#$a5 $oa5"
  ACC_ID=EB1; [[ $ob1 == OPEN*stuck*" 0" ]] && cmt $b1 | grep -q 'memoryMb' && [[ $oa1 == CLOSED*" 1 1" ]] && verdict ✓ "#$b1 超内存 stuck 并写明 memoryMb，并行的 #$a1 照常合并" || verdict ✗ "#$b1 $ob1"
  noleft EBASE

  # EA3：EA2 留下的 PR 上评论打回，复审绑定新 SHA。 / EA3: send back EA2's PR by comment; the re-review binds the new SHA.
  pr=$(cd "$ACC_REPO" && gh pr list --head "sandcastle/issue-$a2" --json number --jq '.[0].number')
  if [ -n "$pr" ]; then
    sha0=$(cd "$ACC_REPO" && gh pr view "$pr" --json headRefOid --jq .headRefOid)
    (cd "$ACC_REPO" && gh pr comment "$pr" --body "/sandcastle Please also trigger the workflow on \`workflow_dispatch\`.") > /dev/null
    start "$a2"; finish
    sha1=$(cd "$ACC_REPO" && gh pr view "$pr" --json headRefOid --jq .headRefOid); oa2=$(outcome "$a2")
    ACC_ID=EA3; [ "$sha1" != "$sha0" ] && [[ $oa2 == OPEN*pr-open*" 1 0" ]] && cmt "$a2" | grep -q "reviewed@$sha1" && verdict ✓ "PR #$pr 按评论改了（${sha0:0:7}→${sha1:0:7}），复审绑定新 SHA，仍留人合并" || verdict ✗ "PR #$pr sha ${sha0:0:7}→${sha1:0:7} $oa2"
    noleft EA3
  else
    ACC_ID=EA3; verdict ✗ "EA2 没留下 PR，打回场景没法跑"
  fi
fi

if has oom; then
  # EB1 单跑（复测 #535）：一个门槛超内存，stuck 并写明 memoryMb。 / EB1 alone (retest of #535): a gate runs out of memory, stuck naming memoryMb.
  b1=$(ticket "Acceptance EB1 ecs memory drill retest" "$(drill_body "acc_eb1r_$tag" DRILL_OOM)")
  echo "b1r=$b1" >> "$D/tickets"
  start "$b1"; finish; ob1=$(outcome $b1)
  ACC_ID=EB1r; [[ $ob1 == OPEN*stuck*" 0" ]] && cmt $b1 | grep -q 'memoryMb' && verdict ✓ "#$b1 超内存 stuck 并写明 memoryMb" || verdict ✗ "#$b1 $ob1"
  noleft EB1r
fi

if has hang; then
  # EB3：一个门槛挂住（commandS 600 秒到点 124），并行的另一个照常合并。 / EB3: one gate hangs (commandS 600 s → 124), the parallel one merges.
  b3=$(ticket "Acceptance EB3 ecs hang drill" "$(drill_body "acc_eb3_$tag" DRILL_HANG)")
  a6=$(ticket "Acceptance EB3 ecs parallel normal" "$(drill_body "acc_eb3p_$tag" '')")
  echo "b3=$b3 a6=$a6" >> "$D/tickets"
  start "$b3,$a6"; finish
  ob3=$(outcome $b3); oa6=$(outcome $a6)
  ACC_ID=EB3; [[ $ob3 == OPEN*stuck*" 0" ]] && cmt $b3 | grep -q 'commandS' && [[ $oa6 == CLOSED*" 1 1" ]] && verdict ✓ "#$b3 命令挂住按 commandS 中止、stuck 并写明，并行的 #$a6 照常合并" || verdict ✗ "#$b3 $ob3 / #$a6 $oa6"
  noleft EB3
fi

if has cancel; then
  # EB4：实现中 cancel，再 cancel 一次；任务要停掉。 / EB4: cancel mid-implement, then once more; the task must stop.
  n=$(ticket "Acceptance EB4 ecs cancel" "$(drill_body "acc_eb4_$tag" '')")
  echo "b4=$n" >> "$D/tickets"
  start "$n"; c1=- c2=- id=
  if waitfor "^\[implement-$n-" 1800; then sleep 30
    id=$(sp runs 2>/dev/null | grep -oE "^ *#$n $n-[0-9]+" | tail -1 | awk '{print $2}')
    sp cancel "$id" >> "$D/cancel.log" 2>&1; c1=$?
    sp cancel "$id" >> "$D/cancel.log" 2>&1; c2=$?
  fi
  finish; o=$(outcome "$n")
  sp inspect "$id" > "$D/inspect-eb4.txt" 2>&1
  ACC_ID=EB4; [ "$c1" = 0 ] && [ "$c2" = 0 ] && [[ $o == *" 0 0" ]] && grep -qiE "cancel|取消" "$D/inspect-eb4.txt" && verdict ✓ "#$n 取消后无 PR，重复取消无害，inspect 记为取消" || verdict ✗ "#$n cancel=$c1/$c2 $o"
  noleft EB4
fi

if has kill; then
  # ED1k：实现中 kill -9 控制进程，旧任务还在跑；重启回收它，续跑后一个 PR。 / ED1k: kill -9 the controller mid-implement with the
  # old task still running; the restart reaps it and the resumed run yields one PR.
  n=$(ticket "Acceptance ED1k ecs kill mid implement" "$(drill_body "acc_ed1k_$tag" '')")
  echo "d1k=$n" >> "$D/tickets"
  start "$n"; k=no
  if waitfor "^\[implement-$n-" 1800; then sleep 60; kill_ctl; k=yes; echo "--- ED1k #$n killed $(date +%T)" >> "$D/run.log"; fi
  orphan=$(tasks)
  start "$n"; finish; o=$(outcome "$n")
  ACC_ID=ED1k; [ $k = yes ] && [ "$orphan" -ge 1 ] && grep -qE "🧹 (删掉了本仓库上次运行留下的 [1-9]|Deleted [1-9])" "$D/run.log" && [[ $o == CLOSED*" 1 1" ]] && verdict ✓ "#$n kill -9 后留下 $orphan 个任务，重启回收并续跑，一个 PR 已合并" || verdict ✗ "#$n killed=$k orphan=$orphan $o"
  noleft ED1k
fi

if has spot; then
  # ES1：Fargate Spot 上跑一个正常议题。 / ES1: one normal ticket on Fargate Spot.
  n=$(ticket "Acceptance ES1 ecs spot normal" "$(drill_body "acc_es1_$tag" '')")
  echo "s1=$n" >> "$D/tickets"
  export ACC_ECS_SPOT=1; start "$n"; finish; unset ACC_ECS_SPOT; o=$(outcome "$n")
  ACC_ID=ES1; [[ $o == CLOSED*" 1 1" ]] && verdict ✓ "#$n Spot 上一个 PR 已合并" || verdict ✗ "#$n $o"
  noleft ES1
fi
