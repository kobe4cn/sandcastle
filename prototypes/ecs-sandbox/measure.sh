# 一轮：启动任务 → 执行服务可用 → 执行/标准输入/退出码/流式 → 拷入 git bundle → 拷出 → 停止。打印各段耗时。
# One round: start task → exec server reachable → exec/stdin/exit code/streaming → copy a git bundle in → copy out → stop. Prints each phase's time.
set -euo pipefail
export AWS_REGION=ap-southeast-2 AWS_PAGER=
now() { perl -MTime::HiRes=time -e 'printf "%.1f", time'; }
SUB=$(aws ec2 describe-subnets --filters Name=default-for-az,Values=true --query 'Subnets[0].SubnetId' --output text)
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=sandpipe-spike --query 'SecurityGroups[0].GroupId' --output text)
TOK=$(openssl rand -hex 16)
t0=$(now)
TASK=$(aws ecs run-task --cluster sandpipe-spike --launch-type FARGATE --task-definition sandpipe-spike \
  --network-configuration "awsvpcConfiguration={subnets=[$SUB],securityGroups=[$SG],assignPublicIp=ENABLED}" \
  --overrides "{\"containerOverrides\":[{\"name\":\"box\",\"environment\":[{\"name\":\"EXEC_TOKEN\",\"value\":\"$TOK\"}]}]}" \
  --tags key=Project,value=sandpipe-spike key=sandpipe.run,value=spike-$$ --query 'tasks[0].taskArn' --output text)
while :; do s=$(aws ecs describe-tasks --cluster sandpipe-spike --tasks $TASK --query 'tasks[0].lastStatus' --output text); [ "$s" = RUNNING ] && break; [ "$s" = STOPPED ] && { aws ecs describe-tasks --cluster sandpipe-spike --tasks $TASK --query 'tasks[0].[stoppedReason,containers[0].reason]' --output text; exit 1; }; perl -e 'select(undef,undef,undef,2)'; done
t1=$(now)
ENI=$(aws ecs describe-tasks --cluster sandpipe-spike --tasks $TASK --query "tasks[0].attachments[0].details[?name=='networkInterfaceId'].value" --output text)
IP=$(aws ec2 describe-network-interfaces --network-interface-ids $ENI --query 'NetworkInterfaces[0].Association.PublicIp' --output text)
H="Authorization: Bearer $TOK"; U=http://$IP:7000
until curl -s -m 2 -H "$H" $U/health >/dev/null; do perl -e 'select(undef,undef,undef,0.5)'; done
t2=$(now)
echo "run→RUNNING $(echo "$t1-$t0"|bc)s  RUNNING→可执行/exec-ready $(echo "$t2-$t1"|bc)s"
r=$(curl -s -H "$H" -X POST $U/exec -d '{"cmd":"read x; echo got:$x; echo err >&2; exit 7","stdin":"secret-via-stdin\n"}'); echo "$r" | tr '\n' ' '; echo
# 流式：每 1 秒一行，看首行到达时间 / streaming: a line per second, time to first line
s=$(now); curl -sN -H "$H" -X POST $U/exec -d '{"cmd":"for i in 1 2 3; do echo tick$i; sleep 1; done"}' | while read -r l; do echo "  +$(echo "$(now)-$s"|bc)s $l"; done
# 未授权 / unauthorized
echo "无令牌/no token: $(curl -s -o /dev/null -w '%{http_code}' -X POST $U/exec -d '{}')"
# 拷入：本仓库 git bundle / copy in: this repo's git bundle
(cd ~/dev/sandcastle && git bundle create -q /tmp/ecs-spike.bundle main); sz=$(wc -c < /tmp/ecs-spike.bundle)
s=$(now); curl -s -H "$H" -T /tmp/ecs-spike.bundle "$U/file?path=/tmp/in/repo.bundle" >/dev/null; c1=$(echo "$(now)-$s"|bc)
s=$(now); curl -s -H "$H" -X POST $U/exec -d '{"cmd":"cd /tmp && git clone -q -b main in/repo.bundle w && cd w && git log --oneline -1 && date > out.txt && git bundle create -q /tmp/out.bundle HEAD"}' | tail -2 | tr '\n' ' '; c2=$(echo "$(now)-$s"|bc)
s=$(now); curl -s -H "$H" "$U/file?path=/tmp/out.bundle" -o /tmp/ecs-spike-out.bundle; c3=$(echo "$(now)-$s"|bc)
echo; echo "bundle $((sz/1024/1024))MB  拷入/in ${c1}s  clone ${c2}s  拷出/out ${c3}s ($(( $(wc -c </tmp/ecs-spike-out.bundle)/1024/1024 ))MB)"
s=$(now); aws ecs stop-task --cluster sandpipe-spike --task $TASK >/dev/null; aws ecs wait tasks-stopped --cluster sandpipe-spike --tasks $TASK; echo "stop→STOPPED $(echo "$(now)-$s"|bc)s"
echo "总在线/total up $(echo "$(now)-$t0"|bc)s"
