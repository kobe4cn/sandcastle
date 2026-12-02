# 原型基础设施（悉尼区，全部打 Project=sandpipe-spike）。 / Prototype infra (Sydney, all tagged Project=sandpipe-spike).
set -euo pipefail
export AWS_REGION=ap-southeast-2 AWS_PAGER=
T=Project=sandpipe-spike; ACCT=$(aws sts get-caller-identity --query Account --output text)
REPO=$ACCT.dkr.ecr.$AWS_REGION.amazonaws.com/sandpipe-spike
aws ecr describe-repositories --repository-names sandpipe-spike >/dev/null 2>&1 || aws ecr create-repository --repository-name sandpipe-spike --tags Key=Project,Value=sandpipe-spike >/dev/null
aws ecr get-login-password | podman login -u AWS --password-stdin "${REPO%%/*}" >/dev/null
podman tag sandpipe-spike:latest $REPO:latest
s=$(date +%s); podman push -q $REPO:latest; echo "push_s=$(( $(date +%s) - s ))"
aws ecs create-cluster --cluster-name sandpipe-spike --tags key=Project,value=sandpipe-spike >/dev/null
aws logs create-log-group --log-group-name /sandpipe-spike --tags Project=sandpipe-spike 2>/dev/null || true
aws logs put-retention-policy --log-group-name /sandpipe-spike --retention-in-days 1
VPC=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=sandpipe-spike --query 'SecurityGroups[0].GroupId' --output text)
if [ "$SG" = None ]; then
  SG=$(aws ec2 create-security-group --group-name sandpipe-spike --description sandpipe-spike --vpc-id $VPC --tag-specifications "ResourceType=security-group,Tags=[{Key=Project,Value=sandpipe-spike}]" --query GroupId --output text)
  aws ec2 authorize-security-group-ingress --group-id $SG --protocol tcp --port 7000 --cidr "$(curl -s https://checkip.amazonaws.com)/32" >/dev/null
fi
cat > /tmp/ecs-spike-td.json <<J
{"family":"sandpipe-spike","networkMode":"awsvpc","requiresCompatibilities":["FARGATE"],"cpu":"1024","memory":"2048",
 "runtimePlatform":{"cpuArchitecture":"ARM64","operatingSystemFamily":"LINUX"},
 "executionRoleArn":"arn:aws:iam::$ACCT:role/ecsTaskExecutionRole",
 "containerDefinitions":[{"name":"box","image":"$REPO:latest","essential":true,"portMappings":[{"containerPort":7000}],
  "logConfiguration":{"logDriver":"awslogs","options":{"awslogs-group":"/sandpipe-spike","awslogs-region":"$AWS_REGION","awslogs-stream-prefix":"box"}}}],
 "tags":[{"key":"Project","value":"sandpipe-spike"}]}
J
aws ecs register-task-definition --cli-input-json file:///tmp/ecs-spike-td.json --query taskDefinition.revision --output text
echo "SG=$SG"
