// ECS 沙箱 CloudFormation 模板的静态检查：不连 AWS，只解析 YAML 断言资源形状与最小权限（#495）。
// Static checks for the ECS sandbox CloudFormation template: parses the YAML locally and asserts resource shapes and least-privilege policies, with no AWS access (#495).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { CollectionTag, ScalarTag } from "yaml";

// CloudFormation 短标签解析成长标签对象：!Ref x → { Ref: "x" }，其余 !Tag v → { "Fn::Tag": v }（序列值收 items）。
// Parse CloudFormation short-form tags into long-form objects: !Ref x → { Ref: "x" }, any other !Tag v → { "Fn::Tag": v } (sequences yield items).
const scalarTag = (name: string): ScalarTag => ({
  tag: `!${name}`,
  resolve: (value: string) => (name === "Ref" ? { Ref: value } : { [`Fn::${name}`]: value }),
});
const seqTag = (name: string): CollectionTag => ({
  tag: `!${name}`,
  collection: "seq",
  resolve: (value: { items: unknown[] }) => ({ [`Fn::${name}`]: value.items }),
});
const customTags = [
  ...["Ref", "GetAtt", "Sub", "Base64", "ImportValue", "FindInMap", "GetAZs"].map(scalarTag),
  ...["Join", "Select", "Split", "If", "Equals", "And", "Or", "Not", "Cidr"].map(seqTag),
];

interface Resource {
  Type: string;
  Properties: Record<string, unknown>;
}
interface Template {
  Parameters: Record<string, { Type?: string; Default?: unknown }>;
  Resources: Record<string, Resource>;
  Outputs: Record<string, { Value: unknown }>;
}
const template = parse(readFileSync(new URL("../deploy/aws/ecs-sandbox.yaml", import.meta.url), "utf8"), {
  customTags,
}) as Template;
const props = (name: string): Record<string, unknown> => template.Resources[name]!.Properties;

/** 一条语句的 Action 展平成字符串数组 / Flatten a statement's Action into a string array */
const actionsOf = (statement: Record<string, unknown>): string[] => {
  const a = statement.Action;
  if (typeof a === "string") return [a];
  if (Array.isArray(a)) return a.map(String);
  return [];
};
const policyStatements = (): Record<string, unknown>[] =>
  (props("ControllerPolicy").PolicyDocument as { Statement: Record<string, unknown>[] }).Statement;

describe("ECS 沙箱 CloudFormation 模板", () => {
  it("参数与资源类型齐全", () => {
    expect(template.Parameters.VpcId?.Type).toBe("AWS::EC2::VPC::Id");
    expect(template.Parameters.SubnetIds?.Type).toBe("List<AWS::EC2::Subnet::Id>");
    expect(template.Parameters.LogRetentionDays?.Type).toBe("Number");
    expect(template.Parameters.LogRetentionDays?.Default).toBe(7);
    // 预览端口范围（#546）：默认 3000–3999，不与 5432 / 6379 / 7000 重叠。
    // The preview port range (#546): defaults 3000-3999, clear of 5432 / 6379 / 7000.
    expect(template.Parameters.PreviewPortFrom?.Type).toBe("Number");
    expect(template.Parameters.PreviewPortFrom?.Default).toBe(3000);
    expect(template.Parameters.PreviewPortTo?.Type).toBe("Number");
    expect(template.Parameters.PreviewPortTo?.Default).toBe(3999);
    const expected: Record<string, string> = {
      Cluster: "AWS::ECS::Cluster",
      Repository: "AWS::ECR::Repository",
      LogGroup: "AWS::Logs::LogGroup",
      ControllerSecurityGroup: "AWS::EC2::SecurityGroup",
      TaskSecurityGroup: "AWS::EC2::SecurityGroup",
      ExecutionRole: "AWS::IAM::Role",
      ControllerPolicy: "AWS::IAM::ManagedPolicy",
    };
    for (const [name, type] of Object.entries(expected)) expect(template.Resources[name]?.Type).toBe(type);
    expect(Object.keys(template.Resources).sort()).toEqual(Object.keys(expected).sort());
    // E4（#501）：集群注册 FARGATE / FARGATE_SPOT 两个容量提供者但不设默认策略——按需路径继续用 launchType，
    // Spot 只在配置 spot: true 时由 RunTask 的 capacityProviderStrategy 显式选。
    // E4 (#501): the cluster registers both FARGATE and FARGATE_SPOT but sets no default strategy — the on-demand path
    // keeps launchType, and Spot is picked explicitly by RunTask's capacityProviderStrategy only with spot: true.
    expect(props("Cluster").CapacityProviders).toEqual(["FARGATE", "FARGATE_SPOT"]);
    expect(props("Cluster").DefaultCapacityProviderStrategy).toBeUndefined();
  });

  it("任务安全组入站两条：执行端口 TCP 7000 与预览端口范围，来源都只有控制进程安全组；出站全开（#546）", () => {
    const ingress = props("TaskSecurityGroup").SecurityGroupIngress as Record<string, unknown>[];
    expect(ingress).toHaveLength(2);
    expect(ingress[0]).toMatchObject({
      IpProtocol: "tcp",
      FromPort: 7000,
      ToPort: 7000,
      SourceSecurityGroupId: { Ref: "ControllerSecurityGroup" },
    });
    // 预览那条（#546）：端口引用两个新参数，来源与执行端口一样只有控制进程安全组、没有任何 CIDR。
    // The preview rule (#546): the ports reference the two new parameters, and like the exec port the source is only the
    // control process security group — no CIDR anywhere.
    expect(ingress[1]).toMatchObject({
      IpProtocol: "tcp",
      FromPort: { Ref: "PreviewPortFrom" },
      ToPort: { Ref: "PreviewPortTo" },
      SourceSecurityGroupId: { Ref: "ControllerSecurityGroup" },
    });
    for (const rule of ingress) {
      expect(rule.CidrIp).toBeUndefined();
      expect(rule.CidrIpv6).toBeUndefined();
      expect(rule.SourceSecurityGroupId).toEqual({ Ref: "ControllerSecurityGroup" });
    }
    const egress = props("TaskSecurityGroup").SecurityGroupEgress as Record<string, unknown>[];
    expect(egress).toHaveLength(1);
    expect(egress[0]).toMatchObject({ IpProtocol: "-1", CidrIp: "0.0.0.0/0" });
  });

  it("两个安全组都建在参数 VpcId 指定的 VPC 里", () => {
    expect(props("ControllerSecurityGroup").VpcId).toEqual({ Ref: "VpcId" });
    expect(props("TaskSecurityGroup").VpcId).toEqual({ Ref: "VpcId" });
  });

  it("控制进程安全组没有入站规则", () => {
    expect(props("ControllerSecurityGroup").SecurityGroupIngress).toBeUndefined();
  });

  it("安全组与策略描述只含 ASCII（EC2 安全组描述和 IAM 策略描述不收非 ASCII，真部署会回滚）", () => {
    const cases: Record<string, unknown> = {
      ControllerSecurityGroup: props("ControllerSecurityGroup").GroupDescription,
      TaskSecurityGroup: props("TaskSecurityGroup").GroupDescription,
      ControllerPolicy: props("ControllerPolicy").Description,
    };
    for (const [name, description] of Object.entries(cases)) {
      expect(typeof description, name).toBe("string");
      expect(description, name).toMatch(/^[\x20-\x7E]+$/);
    }
  });

  it("执行角色信任 ecs-tasks 并挂 AmazonECSTaskExecutionRolePolicy", () => {
    const role = props("ExecutionRole");
    const trust = role.AssumeRolePolicyDocument as { Statement: Record<string, unknown>[] };
    expect(trust.Statement[0]).toMatchObject({
      Effect: "Allow",
      Action: ["sts:AssumeRole"],
      Principal: { Service: "ecs-tasks.amazonaws.com" },
    });
    expect(role.ManagedPolicyArns).toEqual([
      { "Fn::Sub": "arn:${AWS::Partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy" },
    ]);
  });

  it("控制进程策略动作齐全且没有通配（动作不是 \"*\"、也不是 ecs:* 这类服务通配）", () => {
    const all = policyStatements().flatMap(actionsOf);
    expect(all.length).toBeGreaterThan(0);
    for (const action of all) expect(action.includes("*"), action).toBe(false);
    expect(all).toEqual(
      expect.arrayContaining([
        "ecs:RunTask",
        "ecs:StopTask",
        "ecs:DescribeTasks",
        "ecs:ListTasks",
        "ecs:TagResource",
        "ecs:RegisterTaskDefinition",
        "ecs:DescribeTaskDefinition",
        "iam:PassRole",
        "ecr:BatchCheckLayerAvailability",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage",
        "ecr:BatchGetImage",
        "ecr:GetAuthorizationToken",
        "cloudformation:DescribeStacks",
      ]),
    );
  });

  it("任务动作的任务定义资源同时盖住单一族 sandpipe 和 sandpipe-<后缀> 族", () => {
    const statement = policyStatements().find((s) => s.Sid === "TasksInThisCluster")!;
    const prefix = "arn:${AWS::Partition}:ecs:${AWS::Region}:${AWS::AccountId}:task-definition/";
    expect(statement.Resource).toEqual(
      expect.arrayContaining([{ "Fn::Sub": `${prefix}sandpipe:*` }, { "Fn::Sub": `${prefix}sandpipe-*` }]),
    );
  });

  it("iam:PassRole 只限执行角色、ECR 推镜像只限本镜像库、DescribeStacks 只限本栈", () => {
    const byAction = (action: string) =>
      policyStatements().find((s) => actionsOf(s).includes(action)) as Record<string, unknown>;
    expect(byAction("iam:PassRole").Resource).toEqual({ "Fn::GetAtt": "ExecutionRole.Arn" });
    expect(byAction("ecr:PutImage").Resource).toEqual({ "Fn::GetAtt": "Repository.Arn" });
    expect(byAction("cloudformation:DescribeStacks").Resource).toEqual({ Ref: "AWS::StackId" });
  });

  it("ECR 生命周期只保留最近 10 个镜像", () => {
    const lifecycle = props("Repository").LifecyclePolicy as { LifecyclePolicyText: string };
    const policy = JSON.parse(lifecycle.LifecyclePolicyText) as {
      rules: { selection: { countType: string; countNumber: number }; action: { type: string } }[];
    };
    expect(policy.rules).toHaveLength(1);
    expect(policy.rules[0]).toMatchObject({
      selection: { countType: "imageCountMoreThan", countNumber: 10 },
      action: { type: "expire" },
    });
  });

  it("支持 Tags 的资源都打 sandpipe=ecs-sandbox", () => {
    const taggedTypes = [
      "AWS::ECS::Cluster",
      "AWS::ECR::Repository",
      "AWS::Logs::LogGroup",
      "AWS::EC2::SecurityGroup",
      "AWS::IAM::Role",
    ];
    for (const [name, resource] of Object.entries(template.Resources)) {
      if (!taggedTypes.includes(resource.Type)) continue;
      expect(resource.Properties.Tags, name).toContainEqual({ Key: "sandpipe", Value: "ecs-sandbox" });
    }
  });

  it("Outputs 八项齐全", () => {
    expect(Object.keys(template.Outputs).sort()).toEqual(
      [
        "ClusterArn",
        "RepositoryUri",
        "TaskSecurityGroupId",
        "ControllerSecurityGroupId",
        "ExecutionRoleArn",
        "LogGroupName",
        "SubnetIds",
        "ControllerPolicyArn",
      ].sort(),
    );
  });
});
