# 清掉原型的全部 AWS 资源并核对。 / Delete every prototype AWS resource and verify.
export AWS_REGION=ap-southeast-2 AWS_PAGER=
for t in $(aws ecs list-tasks --cluster sandpipe-spike --query taskArns --output text 2>/dev/null); do aws ecs stop-task --cluster sandpipe-spike --task $t >/dev/null; done
for t in $(aws ecs list-tasks --cluster sandpipe-spike --query taskArns --output text 2>/dev/null); do aws ecs wait tasks-stopped --cluster sandpipe-spike --tasks $t; done
for a in $(aws ecs list-task-definitions --family-prefix sandpipe-spike --query taskDefinitionArns --output text); do aws ecs deregister-task-definition --task-definition $a >/dev/null; aws ecs delete-task-definitions --task-definitions $a >/dev/null 2>&1; done
aws ecs delete-cluster --cluster sandpipe-spike >/dev/null 2>&1
aws ecr delete-repository --repository-name sandpipe-spike --force >/dev/null 2>&1
aws logs delete-log-group --log-group-name /sandpipe-spike 2>/dev/null
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=sandpipe-spike --query 'SecurityGroups[0].GroupId' --output text)
[ "$SG" != None ] && for i in 1 2 3 4 5 6 7 8 9 10; do aws ec2 delete-security-group --group-id $SG 2>/dev/null && break; sleep 15; done
echo "--- 核对 / verify"
aws resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=sandpipe-spike --query 'ResourceTagMappingList[].ResourceARN' --output text
aws ecs describe-clusters --clusters sandpipe-spike --query 'clusters[].status' --output text
aws ecr describe-repositories --repository-names sandpipe-spike 2>&1 | grep -c RepositoryNotFound
aws ec2 describe-security-groups --filters Name=group-name,Values=sandpipe-spike --query 'length(SecurityGroups)' --output text
