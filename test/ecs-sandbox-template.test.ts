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
// 序列集合里的元素拿到的是 yaml 库的节点对象，不是普通值；嵌套短标签（!Equals 里的 !Ref、!If 里的映射）要靠
// 节点的 toJSON 展平，断言才能用普通对象比较（#555 起条件与 !If 出站规则进断言）。
// Items of a sequence collection arrive as the yaml library's node objects, not plain values; nested short tags
// (a !Ref inside !Equals, a mapping inside !If) need the nodes' toJSON to flatten them so assertions can compare
// plain objects (conditions and !If egress rules entered assertions with #555).
const plain = (item: unknown): unknown =>
  typeof (item as { toJSON?: () => unknown })?.toJSON === "function"
    ? (item as { toJSON: () => unknown }).toJSON()
    : item;
const seqTag = (name: string): CollectionTag => ({
  tag: `!${name}`,
  collection: "seq",
  resolve: (value: { items: unknown[] }) => ({ [`Fn::${name}`]: value.items.map(plain) }),
});
const customTags = [
  // #567 起 Conditions 里有 !Condition（条件之间组合）：照别的标量标签展平成 { "Fn::Condition": … }。
  // Since #567 the Conditions section carries !Condition (composing conditions); flatten it like the other
  // scalar tags into { "Fn::Condition": … }.
  ...["Ref", "GetAtt", "Sub", "Base64", "ImportValue", "FindInMap", "GetAZs", "Condition"].map(scalarTag),
  ...["Join", "Select", "Split", "If", "Equals", "And", "Or", "Not", "Cidr"].map(seqTag),
];

interface Resource {
  Type: string;
  Properties: Record<string, unknown>;
  Condition?: string;
}
interface Template {
  Parameters: Record<string, { Type?: string; Default?: unknown; AllowedValues?: string[] }>;
  Conditions?: Record<string, unknown>;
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
    // internal 模式的参数（#555）：私有子网与路由表默认空，VPC 端点默认关闭（关闭时没有固定费用）。
    // Parameters for internal mode (#555): private subnets and route tables default to empty, and the VPC
    // endpoints are off by default (no fixed cost when off).
    expect(template.Parameters.PrivateSubnetIds?.Type).toBe("CommaDelimitedList");
    expect(template.Parameters.PrivateSubnetIds?.Default).toBe("");
    expect(template.Parameters.EnableVpcEndpoints?.Type).toBe("String");
    expect(template.Parameters.EnableVpcEndpoints?.AllowedValues).toEqual(["true", "false"]);
    expect(template.Parameters.EnableVpcEndpoints?.Default).toBe("false");
    expect(template.Parameters.PrivateRouteTableIds?.Type).toBe("CommaDelimitedList");
    expect(template.Parameters.PrivateRouteTableIds?.Default).toBe("");
    expect(template.Parameters.S3PrefixListId?.Type).toBe("String");
    expect(template.Parameters.S3PrefixListId?.Default).toBe("");
    // #567：端点客户端 CIDR 可选、默认空串（留空不加放行规则）。
    // #567: the endpoint client CIDR is optional and defaults to the empty string (no allow rule when empty).
    expect(template.Parameters.EndpointClientCidr?.Type).toBe("String");
    expect(template.Parameters.EndpointClientCidr?.Default).toBe("");
    const expected: Record<string, string> = {
      Cluster: "AWS::ECS::Cluster",
      Repository: "AWS::ECR::Repository",
      LogGroup: "AWS::Logs::LogGroup",
      ControllerSecurityGroup: "AWS::EC2::SecurityGroup",
      TaskSecurityGroup: "AWS::EC2::SecurityGroup",
      // internal 模式（#555）：internal 任务安全组、端点安全组，以及为避开安全组互相引用的循环依赖
      // 而拆出来的独立出入站规则资源。
      // Internal mode (#555): the internal task security group, the endpoint security group, and the standalone
      // ingress/egress rule resources split out to avoid circular references between security groups.
      InternalTaskSecurityGroup: "AWS::EC2::SecurityGroup",
      EndpointSecurityGroup: "AWS::EC2::SecurityGroup",
      ControllerProxyIngress: "AWS::EC2::SecurityGroupIngress",
      InternalEndpointsEgress: "AWS::EC2::SecurityGroupEgress",
      EcrApiEndpoint: "AWS::EC2::VPCEndpoint",
      EcrDkrEndpoint: "AWS::EC2::VPCEndpoint",
      LogsEndpoint: "AWS::EC2::VPCEndpoint",
      S3Endpoint: "AWS::EC2::VPCEndpoint",
      // #557（E3b-3）：ECR Public 的 pull-through cache 规则 + 执行角色用它建缓存仓库、导入镜像的两条动作。
      // #557 (E3b-3): the ECR Public pull-through-cache rule plus the two actions letting the execution role create the
      // cache repositories and import upstream images with it.
      PullThroughCacheRule: "AWS::ECR::PullThroughCacheRule",
      ExecutionPullThroughPolicy: "AWS::IAM::Policy",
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

  it("internal 任务安全组入站与公网任务安全组完全相同；出站只有三类——白名单代理、端点安全组、S3 前缀列表，没有 CIDR（#555）", () => {
    // 入站照抄任务安全组的两条：执行端口 7000 和预览端口范围，来源都只有控制进程安全组。
    // Ingress copies the task security group's two rules: exec port 7000 and the preview port range, sourced
    // only from the control process security group.
    expect(props("InternalTaskSecurityGroup").SecurityGroupIngress).toEqual(props("TaskSecurityGroup").SecurityGroupIngress);
    // 出站三类。其中到端点安全组的 443 是独立资源 InternalEndpointsEgress：内联在两个安全组里会形成
    // InternalTask ⇄ Endpoint 的循环依赖，只能拆出来（CloudFormation 不允许资源互相引用）。
    // Three egress kinds. The 443 to the endpoint security group lives in the standalone resource
    // InternalEndpointsEgress: inlining it on both groups would form an InternalTask ⇄ Endpoint circular
    // dependency, which CloudFormation rejects.
    const ruleOf = (item: Record<string, unknown>): Record<string, unknown> =>
      "Fn::If" in item ? ((item["Fn::If"] as unknown[])[1] as Record<string, unknown>) : item;
    const inline = (props("InternalTaskSecurityGroup").SecurityGroupEgress as Record<string, unknown>[]).map(ruleOf);
    const standaloneEgress = Object.entries(template.Resources).filter(([, r]) => r.Type === "AWS::EC2::SecurityGroupEgress");
    expect(standaloneEgress.map(([name]) => name)).toEqual(["InternalEndpointsEgress"]);
    const egress = props("InternalEndpointsEgress");
    expect(egress.GroupId).toEqual({ Ref: "InternalTaskSecurityGroup" });
    const all = [
      ...inline,
      {
        IpProtocol: egress.IpProtocol,
        FromPort: egress.FromPort,
        ToPort: egress.ToPort,
        DestinationSecurityGroupId: egress.DestinationSecurityGroupId,
      },
    ];
    expect(all).toHaveLength(3);
    expect(all).toContainEqual({
      IpProtocol: "tcp",
      FromPort: 3128,
      ToPort: 3128,
      DestinationSecurityGroupId: { Ref: "ControllerSecurityGroup" },
    });
    expect(all).toContainEqual({
      IpProtocol: "tcp",
      FromPort: 443,
      ToPort: 443,
      DestinationSecurityGroupId: { Ref: "EndpointSecurityGroup" },
    });
    expect(all).toContainEqual({
      IpProtocol: "tcp",
      FromPort: 443,
      ToPort: 443,
      DestinationPrefixListId: { Ref: "S3PrefixListId" },
    });
    for (const rule of all) {
      expect(rule.CidrIp).toBeUndefined();
      expect(rule.CidrIpv6).toBeUndefined();
    }
    // S3 前缀列表那一条在列表项层面裹 !If：没填 S3PrefixListId 时整条省略（AWS::NoValue），不是留半条规则。
    // The S3 prefix-list rule is wrapped in an item-level !If: with S3PrefixListId unset the whole rule is
    // omitted (AWS::NoValue) rather than left half-specified.
    const s3If = (props("InternalTaskSecurityGroup").SecurityGroupEgress as Record<string, unknown>[]).find((r) =>
      "Fn::If" in r,
    ) as Record<string, unknown>;
    expect(s3If["Fn::If"]).toMatchObject(["S3PrefixListConfigured", expect.anything(), { Ref: "AWS::NoValue" }]);
  });

  it("端点安全组入站都是 TCP 443：internal 任务无条件，控制进程与 default 任务在开启端点时，EndpointClientCidr 非空时该 CIDR（#567）", () => {
    const ingress = props("EndpointSecurityGroup").SecurityGroupIngress as Record<string, unknown>[];
    expect(ingress).toHaveLength(4);
    // 第一条不带条件：internal 任务（#555 原样）。开启端点后接口端点的私有 DNS 对整个 VPC 生效，控制进程与
    // default 任务的 ECR / Logs 流量也会落到端点上，所以要一并放行（#567）；后三条都在列表项层面裹 !If，
    // 条件不满足时整条省略（AWS::NoValue），EnableVpcEndpoints=false 时安全组与之前完全一样。
    // The first rule is unconditional: internal tasks (unchanged since #555). With endpoints enabled the
    // interface endpoints' private DNS applies VPC-wide, so the control process's and default tasks' ECR / Logs
    // traffic lands on the endpoints too and must be allowed as well (#567); the last three rules are wrapped
    // in item-level !If — when the condition is false the whole rule is omitted (AWS::NoValue), leaving the
    // security group exactly as before with EnableVpcEndpoints=false.
    expect(ingress[0]).toMatchObject({
      IpProtocol: "tcp",
      FromPort: 443,
      ToPort: 443,
      SourceSecurityGroupId: { Ref: "InternalTaskSecurityGroup" },
    });
    expect(ingress[0].CidrIp).toBeUndefined();
    // 内联而不是独立 Ingress 资源：ControllerSecurityGroup / TaskSecurityGroup 不引用端点安全组，不成环，
    // 独立 SecurityGroupIngress 仍然只有 ControllerProxyIngress 一条（下面控制进程安全组的用例单独断言）。
    // Inlined rather than standalone ingress resources: ControllerSecurityGroup / TaskSecurityGroup never
    // reference the endpoint security group, so no cycle; the only standalone SecurityGroupIngress stays
    // ControllerProxyIngress (asserted separately by the control-process test below).
    const expected: [string, Record<string, unknown>][] = [
      ["VpcEndpoints", { SourceSecurityGroupId: { Ref: "ControllerSecurityGroup" } }],
      ["VpcEndpoints", { SourceSecurityGroupId: { Ref: "TaskSecurityGroup" } }],
      ["EndpointClientCidrConfigured", { CidrIp: { Ref: "EndpointClientCidr" } }],
    ];
    for (const [index, [condition, source]] of expected.entries()) {
      const rule = ingress[index + 1] as Record<string, unknown>;
      expect(rule["Fn::If"], `rule ${index + 1}`).toMatchObject([
        condition,
        expect.objectContaining({ IpProtocol: "tcp", FromPort: 443, ToPort: 443, ...source }),
        { Ref: "AWS::NoValue" },
      ]);
    }
  });

  it("EndpointClientCidrConfigured 条件同时要求开启端点且参数非空（#567）", () => {
    // 静态检查代替部署验证：条件在 VpcEndpoints 之上再判 EndpointClientCidr 非空串，留空或端点关闭时
    // CIDR 放行规则整条省略。
    // Static checks stand in for a deployment: the condition requires VpcEndpoints on top of a non-empty
    // EndpointClientCidr, so the CIDR allow rule is omitted entirely when either is off.
    expect(template.Conditions?.EndpointClientCidrConfigured).toEqual({
      "Fn::And": [
        { "Fn::Condition": "VpcEndpoints" },
        { "Fn::Not": [{ "Fn::Equals": [{ Ref: "EndpointClientCidr" }, ""] }] },
      ],
    });
  });

  it("四个安全组都建在参数 VpcId 指定的 VPC 里", () => {
    for (const name of [
      "ControllerSecurityGroup",
      "TaskSecurityGroup",
      "InternalTaskSecurityGroup",
      "EndpointSecurityGroup",
    ]) {
      expect(props(name).VpcId, name).toEqual({ Ref: "VpcId" });
    }
  });

  it("控制进程安全组内联入站为空；白名单代理入站是独立资源：只有一条 TCP 3128，来源只有 internal 任务安全组（#555）", () => {
    // 3128 不能内联进 ControllerSecurityGroup：internal 任务安全组的出站引用控制进程、内联入站又引用 internal
    // 任务安全组，会形成循环依赖，只能拆成独立资源。
    // TCP 3128 cannot be inlined into ControllerSecurityGroup: the internal task group's egress references the
    // controller while an inline ingress would reference the internal task group — a circular dependency, so the
    // rule has to be a standalone resource.
    expect(props("ControllerSecurityGroup").SecurityGroupIngress).toBeUndefined();
    const standalone = Object.entries(template.Resources).filter(([, r]) => r.Type === "AWS::EC2::SecurityGroupIngress");
    expect(standalone.map(([name]) => name)).toEqual(["ControllerProxyIngress"]);
    expect(props("ControllerProxyIngress")).toMatchObject({
      GroupId: { Ref: "ControllerSecurityGroup" },
      IpProtocol: "tcp",
      FromPort: 3128,
      ToPort: 3128,
      SourceSecurityGroupId: { Ref: "InternalTaskSecurityGroup" },
    });
    expect(props("ControllerProxyIngress").CidrIp).toBeUndefined();
  });

  it("安全组与策略描述只含 ASCII（EC2 安全组描述和 IAM 策略描述不收非 ASCII，真部署会回滚）", () => {
    const cases: Record<string, unknown> = {
      ControllerSecurityGroup: props("ControllerSecurityGroup").GroupDescription,
      TaskSecurityGroup: props("TaskSecurityGroup").GroupDescription,
      InternalTaskSecurityGroup: props("InternalTaskSecurityGroup").GroupDescription,
      EndpointSecurityGroup: props("EndpointSecurityGroup").GroupDescription,
      ControllerPolicy: props("ControllerPolicy").Description,
      // AWS::IAM::Policy 没有 Description 属性，查 PolicyName / AWS::IAM::Policy has no Description property, so check PolicyName
      ExecutionPullThroughPolicy: props("ExecutionPullThroughPolicy").PolicyName,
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
        "servicequotas:GetServiceQuota",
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

  it("servicequotas:GetServiceQuota 不支持资源级限定，Resource 只能是 \"*\"（#587）", () => {
    const statement = policyStatements().find((s) => s.Sid === "ServiceQuotaReadNoResourceLevel")!;
    expect(statement.Effect).toBe("Allow");
    expect(statement.Action).toBe("servicequotas:GetServiceQuota");
    expect(statement.Resource).toBe("*");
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

  it("VPC 端点默认关闭：条件 VpcEndpoints 引用 EnableVpcEndpoints，四个端点资源都带该条件（#555）", () => {
    // 静态检查代替部署验证：参数默认 "false" + 端点资源全部带 Condition，关闭时一个端点都不建。
    // Static checks stand in for a deployment: with the parameter default "false" and every endpoint resource
    // carrying the Condition, none of the endpoints get created when off.
    expect(template.Conditions?.VpcEndpoints).toEqual({ "Fn::Equals": [{ Ref: "EnableVpcEndpoints" }, "true"] });
    for (const name of ["EcrApiEndpoint", "EcrDkrEndpoint", "LogsEndpoint", "S3Endpoint"]) {
      expect(template.Resources[name]?.Condition, name).toBe("VpcEndpoints");
    }
  });

  it("pull-through cache 规则带 VpcEndpoints 条件，前缀 ecr-public、上游 public.ecr.aws（#557）", () => {
    // internal 的辅助容器镜像改写到 <ECR>/ecr-public/docker/library/…，靠这条规则在首次拉取时自动建缓存仓库；端点关闭时
    // internal 本来就起不来，规则跟着一起不建。资源不支持 Tags。
    // Internal's sidecar images rewrite into <ECR>/ecr-public/docker/library/…, and this rule auto-creates the cache
    // repository at first pull; with the endpoints off internal can't start anyway, so the rule stays away too. The
    // resource supports no Tags.
    expect(template.Resources.PullThroughCacheRule?.Condition).toBe("VpcEndpoints");
    expect(props("PullThroughCacheRule")).toEqual({ EcrRepositoryPrefix: "ecr-public", UpstreamRegistryUrl: "public.ecr.aws" });
  });

  it("执行角色的 pull-through 策略：只有建仓库和导入上游镜像两个动作，资源只限 repository/ecr-public/*（#557）", () => {
    expect(template.Resources.ExecutionPullThroughPolicy?.Condition).toBe("VpcEndpoints");
    const policy = props("ExecutionPullThroughPolicy");
    expect(policy.Roles).toEqual([{ Ref: "ExecutionRole" }]);
    const statement = (policy.PolicyDocument as { Statement: Record<string, unknown>[] }).Statement[0]!;
    expect(actionsOf(statement).sort()).toEqual(["ecr:BatchImportUpstreamImage", "ecr:CreateRepository"]);
    expect(statement.Resource).toEqual({
      "Fn::Sub": "arn:${AWS::Partition}:ecr:${AWS::Region}:${AWS::AccountId}:repository/ecr-public/*",
    });
  });

  it("三个接口端点（ecr.api、ecr.dkr、logs）挂私有子网和端点安全组并开私有 DNS，S3 网关端点挂私有路由表（#555）", () => {
    const serviceName = (name: string): unknown =>
      (props(name).ServiceName as { "Fn::Sub": string })["Fn::Sub"];
    expect(serviceName("EcrApiEndpoint")).toBe("com.amazonaws.${AWS::Region}.ecr.api");
    expect(serviceName("EcrDkrEndpoint")).toBe("com.amazonaws.${AWS::Region}.ecr.dkr");
    expect(serviceName("LogsEndpoint")).toBe("com.amazonaws.${AWS::Region}.logs");
    expect(serviceName("S3Endpoint")).toBe("com.amazonaws.${AWS::Region}.s3");
    for (const name of ["EcrApiEndpoint", "EcrDkrEndpoint", "LogsEndpoint"]) {
      expect(props(name).VpcEndpointType, name).toBe("Interface");
      expect(props(name).PrivateDnsEnabled, name).toBe(true);
      expect(props(name).VpcId, name).toEqual({ Ref: "VpcId" });
      expect(props(name).SubnetIds, name).toEqual({ Ref: "PrivateSubnetIds" });
      expect(props(name).SecurityGroupIds, name).toEqual([{ Ref: "EndpointSecurityGroup" }]);
    }
    expect(props("S3Endpoint").VpcEndpointType).toBe("Gateway");
    expect(props("S3Endpoint").RouteTableIds).toEqual({ Ref: "PrivateRouteTableIds" });
  });

  it("Outputs 十项齐全：新增 internal 任务安全组与私有子网，原八项不变（#555）", () => {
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
        "InternalTaskSecurityGroupId",
        "PrivateSubnetIds",
      ].sort(),
    );
    expect(template.Outputs.InternalTaskSecurityGroupId?.Value).toEqual({ Ref: "InternalTaskSecurityGroup" });
    expect(template.Outputs.PrivateSubnetIds?.Value).toEqual({ "Fn::Join": [",", { Ref: "PrivateSubnetIds" }] });
  });
});
