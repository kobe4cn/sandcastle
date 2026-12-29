# ECS sandbox manual

[中文](ecs-sandbox.zh-CN.md) | English

For a first run of sandpipe on AWS ECS Fargate: follow this page from zero to a working setup, and tear it all down when you're done. The design decision is ADR 0015. Full parameter semantics live in [docs/config.md](config.md) (the "ECS sandbox (deployment)" section and the `sandbox: await ecsSandbox(opts)` row of the "Optional" table); this page is organized by steps and does not repeat them. Examples use placeholders throughout (`<account-id>`, `vpc-xxxx`) — substitute your own values.

## When to use it and how it fits together

The ECS sandbox puts each ticket in a Fargate task in your own AWS account. The control process (`sandpipe run`) runs on one EC2 instance: it creates and stops tasks through the AWS API, then runs commands, agent sessions and the gate over the exec service inside the task (listening on :7000), reached on its private IP. The task's repository is synced in by the control process as a bundle (not cloned from GitHub), and the commits and files the agent produces come back over the exec channel.

```mermaid
flowchart LR
    subgraph ec2["Control-process EC2 (same VPC as the tasks)"]
        run["sandpipe run (control process)"] --- proxy["Allow-list proxy (internal only, :3128)"]
    end
    subgraph task["One Fargate task per ticket"]
        exec["Exec service (:7000)"]
        agent["Agent sessions / gate commands"]
    end
    forge["GitHub / GitLab"]
    ecr["ECR / CloudWatch Logs"]
    run -- "RunTask / StopTask (instance-role credentials)" --> task
    run <-- "/exec over the private IP (random token)" --> exec
    exec --- agent
    agent -- "via task egress (default: public internet / internal: proxy + endpoints)" --> forge
    task -- "pull image / ship logs" --> ecr
```

The trade-off against the local Podman sandbox:

| Dimension | Local Podman sandbox | ECS sandbox |
| --- | --- | --- |
| Isolation | Same machine as the control process, one shared kernel | One Fargate task per ticket, in your own account and VPC |
| Billing | Your machine, nothing extra | Billed per task runtime (vCPU / memory-seconds); stopped tasks stop billing |
| Local dependencies | podman installed and working | No local sandbox containers; podman or docker only for the automatic image build |
| Fits | One machine, cost-sensitive, few tickets | Stronger isolation, parallel tickets, a control process resident on EC2 |

## Prerequisites

### On the AWS side

- An AWS account and a chosen region (`<region>` in the examples); every command on this page runs under one `AWS_DEFAULT_REGION` / config chain.
- A VPC with at least two public subnets (`SubnetIds` wants multiple availability zones); internal mode additionally needs private subnets and their route tables, with the VPC's DNS resolution and DNS hostnames both on (the interface endpoints' private DNS depends on both).
- The tasks and the control process must sit in the same VPC (the exec service is reached over the private IP only).

### The control-process EC2 instance

- In the same VPC as the tasks, with an instance role: the control process calls ECS / ECR / CloudFormation through AWS's default credential chain using it (credentials never enter a task).
- After deploying the stack, attach the policy the `ControllerPolicyArn` output points at to that instance role (without it no task starts and none can be listed).
- Also attach the `ControllerSecurityGroupId` output to the instance: the task security group admits only TCP 7000 and the preview port range from it — without it the exec service is unreachable.
- Install the `aws` CLI with working credentials — every check in `sandpipe doctor`'s ECS group probes through it.
- With the control process itself in a container, IMDS is out of reach (hop limit 1): under internal mode pass `proxyHost` explicitly and use host networking (see "Troubleshooting").

### Local tooling and npm dependencies

- The host needs podman (docker as the fallback) for the automatic build / push. Not needed when you supply your own `image` + `taskDefinition`.
- The optional peer dependencies must be installed next to sandpipe: `@aws-sdk/client-ecs`, `@aws-sdk/client-ecr` (only the automatic build loads it — a config giving `image` doesn't need it) and `@aws-sdk/client-cloudformation`:

```sh
pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-ecr @aws-sdk/client-cloudformation
pnpm exec sandpipe run
# or a one-off run:
pnpm dlx --package sandpipe --package @aws-sdk/client-ecs --package @aws-sdk/client-ecr \
  --package @aws-sdk/client-cloudformation sandpipe run
```

## Deploy the CloudFormation stack

The template ships inside the npm package at `deploy/aws/ecs-sandbox.yaml`, sits at the same path in the releases repository, and is attached to every release as the asset `ecs-sandbox.yaml`. The stack name is yours — the config's `stack` must match it (this page uses `sandpipe-ecs-sandbox` throughout):

```sh
# Default mode: tasks in public subnets, public IP, unrestricted egress
aws cloudformation deploy --template-file deploy/aws/ecs-sandbox.yaml --stack-name sandpipe-ecs-sandbox \
  --parameter-overrides VpcId=vpc-xxxx SubnetIds=subnet-xxxx,subnet-xxxx \
  --capabilities CAPABILITY_IAM
# Internal mode: tasks in private subnets, no public IP, egress only to the allow-list proxy and VPC endpoints
aws cloudformation deploy --template-file deploy/aws/ecs-sandbox.yaml --stack-name sandpipe-ecs-sandbox \
  --parameter-overrides VpcId=vpc-xxxx SubnetIds=subnet-xxxx,subnet-xxxx \
    PrivateSubnetIds=subnet-xxxx,subnet-xxxx EnableVpcEndpoints=true \
    PrivateRouteTableIds=rtb-xxxx,rtb-xxxx S3PrefixListId=pl-xxxx \
  --capabilities CAPABILITY_IAM
```

When to fill each parameter (semantic detail and known pitfalls in the "ECS sandbox (deployment)" section of [docs/config.md](config.md)):

| Parameter | When to fill it |
| --- | --- |
| `VpcId` | Required. The VPC the tasks run in; the control process EC2 must be in it too |
| `SubnetIds` | Required. The public subnets for default-mode tasks (comma-separated; span availability zones) |
| `PrivateSubnetIds` | Required for internal mode. The private subnets (comma-separated); interface endpoints attach to them too when enabled |
| `EnableVpcEndpoints` | Turn on (`"true"`) for internal mode. With endpoints off, tasks in private subnets never start (no image pull); default `"false"`, no fixed cost |
| `PrivateRouteTableIds` | Required when endpoints are on. The private subnets' route tables (comma-separated) the S3 gateway endpoint writes routes into |
| `S3PrefixListId` | Fill for internal mode. The `pl-` id of the S3 managed prefix list `com.amazonaws.<region>.s3` — no GetAtt exists, look it up and fill it in by hand |
| `EndpointClientCidr` | Optional. The IPv4 CIDR of other workloads in the same VPC that need ECR / Logs (usually the VPC's CIDR); left empty no rule is added |
| `LogRetentionDays` | Default 7. The task log group's retention in days |
| `PreviewPortFrom` / `PreviewPortTo` | Defaults 3000 / 3999. The port range `sandpipe preview` probes tasks on; it must not cover 5432 / 6379 / 7000 (the test services and the exec service) |

What the stack creates: an ECS cluster (registering both `FARGATE` and `FARGATE_SPOT` capacity providers), an ECR repository (lifecycle keeps only the latest 10 images), a CloudWatch Logs group, the security groups, a task execution role and the least-privilege policy for the control process; with endpoints on, three interface endpoints, an S3 gateway endpoint and an ECR pull-through cache rule. Every resource carries the `sandpipe=ecs-sandbox` tag. Updating the stack is the same deploy command again.

Read the outputs like this:

```sh
aws cloudformation describe-stacks --stack-name sandpipe-ecs-sandbox --query 'Stacks[0].Outputs'
```

`ClusterArn`, `RepositoryUri`, `TaskSecurityGroupId`, `ExecutionRoleArn`, `LogGroupName` and `SubnetIds` are consumed by the sandbox configuration itself — no copying by hand; internal mode adds `InternalTaskSecurityGroupId` and `PrivateSubnetIds`. What you do by hand is attach two things to the control-process EC2:

```sh
# The policy goes on the instance role (substitute your EC2 instance role for <role-name>)
aws iam attach-role-policy --role-name <role-name> --policy-arn <ControllerPolicyArn output value>
# The security group goes on the instance (--groups replaces the whole set — list the existing ones too)
aws ec2 modify-instance-attribute --instance-id <instance-id> \
  --groups <existing security group…> <ControllerSecurityGroupId output value>
```

## Project configuration

The minimal config needs only the stack name (the region defaults to `AWS_REGION`):

```ts
import { defineProject, ecsSandbox } from "sandpipe";

export default defineProject({
  // …everything else as your project needs…
  sandbox: await ecsSandbox({ stack: "sandpipe-ecs-sandbox" }),
});
```

Common combination one: internal network + test services (the configured `runPolicy.network.mode` value is injected into `opts` automatically — no need to pass it again; services run as sidecar containers in the task, with image-source limits under internal — see the deployment section of config):

```ts
export default defineProject({
  // …everything else as your project needs…
  runPolicy: { network: { mode: "internal" } },
  isolation: {
    services: {
      postgres: {},
      redis: {},
    },
  },
  sandbox: await ecsSandbox({ stack: "sandpipe-ecs-sandbox" }),
});
```

Common combination two: Spot capacity + checkpoint + resource sizing (the configured `resources` value is injected the same way; it rounds up into a legal Fargate combination):

```ts
export default defineProject({
  // …everything else as your project needs…
  runPolicy: { resources: { cpus: 2, memoryMb: 4096 } },
  sandbox: await ecsSandbox({
    stack: "sandpipe-ecs-sandbox",
    spot: true, // FARGATE_SPOT; a reclaim reruns on its own (see "Troubleshooting")
    checkpointS: 300, // default 300 seconds; 0 disables
  }),
});
```

The remaining options in one pass (detail and defaults in the `sandbox: await ecsSandbox(opts)` row of the "Optional" table in [docs/config.md](config.md)): `image` + `taskDefinition` supply a ready image and task definition (they must match; `taskDefinition` alone is a config error; this path has no idle fallback, see below); with neither, the image is built and pushed automatically from `.sandcastle/Containerfile` (`containerfile` to change it); `arch` defaults to `arm64`; `assignPublicIp` defaults to `true` and is ignored under internal; `readyTimeoutS` defaults to 300; `proxyHost` defaults to the EC2 instance metadata's local-ipv4.

What `runPolicy` does under ECS (matching the `runPolicy` row of config): in force are `timeouts.stageS` / `timeouts.ticketS` / `timeouts.commandS` and `network.mode`; `resources.cpus` / `memoryMb` count only when they match the task definition's CPU / memory — otherwise they are unsupported; `resources.pids` is unsupported. A `commandS` timeout SIGKILLs the whole process group outright (no local-Podman-style TERM → grace → KILL), with exit code 124 and a timeout line. The rest (`mounts.mode`, `credentials.*`) is unverified on ECS, and under `mode: "enforce"` configuring them refuses to start — keep only the items above in `runPolicy`.

## Run and verify

`sandpipe doctor` grows an "ECS sandbox" group only when the ECS sandbox is configured; item by item: the `aws` CLI is usable; the stack exists with complete Outputs (`ClusterArn` / `TaskSecurityGroupId` / `SubnetIds` — any one missing fails); the control process holds `ecs:DescribeTasks` permission (probing whether `ControllerPolicyArn` was attached); the on-demand Fargate vCPU quota (L-3032A538) fits `maxParallel` tasks; podman / docker works on the host. Fix any fail before running.

On the first `run` (the automatic path without `image` / `taskDefinition`): the host builds the image by content hash — your Containerfile plus a `COPY` of the exec-service script and an `ENTRYPOINT` of node (the base image must carry node >= 22 and bash) — and unchanged content means no rebuild (ECR already holding the tag skips the build engine); build and push each log one line with their duration. A task definition is then registered: the family `sandpipe-<first 8 of the repo hash>` (plus `-<8 chars>` with services), reused when the image, CPU, memory and architecture all match; old revisions are never cleaned up.

Each task carries three tags on the AWS side: `sandpipe.repo` (a 16-hex hash of this machine's repository path — repos on one machine stay apart), `sandpipe.run` (this control process's run id) and `sandpipe.issue` (the ticket number, present when known). To look at tasks:

```sh
CLUSTER=<ClusterArn output value>
aws ecs list-tasks --cluster "$CLUSTER" --desired-status RUNNING
aws ecs describe-tasks --cluster "$CLUSTER" --tasks <task-arn> --include TAGS \
  --query 'tasks[0].tags[?starts_with(key, `sandpipe.`)]'
```

Finding a task by ticket number is describing each RUNNING task and filtering on the `sandpipe.issue` tag (that is how `sandpipe preview` finds it).

Preview: `sandpipe preview <issue>` has no gateway and no token under ECS — it looks up this repository's running task for the ticket, starts `preview.command` in the background in the task over the exec service when one is configured (output goes to `/tmp/sandpipe-preview.log`), then waits for the port on the task's private IP over TCP (60 seconds) and prints `http://<private IP>:<port>`. The address is reachable only inside the VPC, so run `preview` on the control-process machine; starting the command reads the token file `create` wrote (`${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens/`), so run it as the user that created the task. The command gets the service connection variables derived from `isolation.services` (`DATABASE_URL`, `REDIS_URL`, …) but not the `.env` or `isolation.env(runId)` ones. `--close` only prints a note — there is no gateway to remove; the address dies with the task.

## Exit, orphan tasks and cost

Three layers of backstop keep a task from billing forever once you stop tending it:

1. **Ctrl-C / SIGTERM**: on its way out the control process stops this run's tasks in this repository (ones still being created, not yet handed over, included), sharing the 10-second cap with the exit notification and issuing StopTask in parallel; a failure only warns.
2. **Idle fallback**: each task's exec service exits on its own — and ends the task — when no request is in flight and nothing has arrived for `runPolicy.timeouts.ticketS` (3600 seconds by default) (an in-flight request doesn't count as idle, so a long agent session is never killed by mistake). Note that a caller-supplied `image` / `taskDefinition` runs the older exec-service script and has no such fallback.
3. **Startup reclaim**: once the control process holds the run lock it first stops this repository's RUNNING tasks left by *other* runs — orphans from a host crash or network loss never run alongside the new round of sessions.

Cost composition and control suggestions:

- **Fargate compute**: billed per vCPU and memory-second, only while a task runs. Suggestions: size `resources` to actual need (default 2 vCPU / 4096 MB — smaller when you can); turn on `spot: true` for tickets that tolerate interruption (Spot usually prices below on-demand); `maxParallel` caps the concurrent task count.
- **VPC endpoints**: with them on, the interface endpoints bill per hour (config estimates about 20–30 USD/month, varying with the availability-zone count) — leave them off unless you use internal.
- **ECR storage**: the repository's lifecycle keeps only 10 images automatically; the internal mode's pull-through cache repository bills storage too (tiny).
- **CloudWatch Logs**: billed per ingestion and storage; `LogRetentionDays` (default 7) bounds retention.

## Teardown checklist

Tear down in this order once you're done; all commands use placeholders. The first two steps (empty ECR, delete the stack) have no order between them, but emptying must come **before** deletion — a non-empty repository blocks stack deletion:

- [ ] Stop the control process (`systemctl --user stop sandpipe` / `launchctl unload …`) and confirm no RUNNING tasks remain (commands in the previous section)
- [ ] Empty the ECR repository, then delete the stack (the repository name is generated by CloudFormation — take it from the `RepositoryUri` output, the part after the first `/`; the delete step is skipped when it is already empty):

```sh
REPO=$(aws cloudformation describe-stacks --stack-name sandpipe-ecs-sandbox \
  --query "Stacks[0].Outputs[?OutputKey=='RepositoryUri'].OutputValue" --output text | cut -d/ -f2-)
aws ecr list-images --repository-name "$REPO" --query 'imageIds[*]' --output json > /tmp/ids.json
if grep -q imageDigest /tmp/ids.json; then
  aws ecr batch-delete-image --repository-name "$REPO" --image-ids file:///tmp/ids.json
fi
aws cloudformation delete-stack --stack-name sandpipe-ecs-sandbox
```

- [ ] Delete the pull-through cache repository (the one starting with `ecr-public/`): ECR creates it on the first image pull, the stack doesn't own it, and it must be removed by hand after the stack is gone (`aws ecr delete-repository --repository-name <repository-name> --force`)
- [ ] Deregister and delete the `sandpipe-*` task definitions: the control-process policy lacks `ecs:DeregisterTaskDefinition`, so use administrator credentials — deregister first, then delete (`delete-task-definitions` takes several at once and accepts only deregistered ones):

```sh
aws ecs list-task-definitions --family-prefix sandpipe- --status ACTIVE
aws ecs deregister-task-definition --task-definition <task-definition-arn>
aws ecs delete-task-definitions --task-definitions <task-definition-arn> [<task-definition-arn>…]
```

- [ ] Detach the control process's role and instance profile: `aws iam detach-role-policy --role-name <role-name> --policy-arn <ControllerPolicyArn output value>`, then delete the role and instance profile as needed (administrator credentials)
- [ ] Delete the private subnets and route tables you created for this sandbox (skip when you used an existing VPC; the S3 gateway endpoint's routes vanish with the stack, the route tables themselves don't)

## Troubleshooting

Common errors and their causes (wording as the terminal prints it):

| Symptom | Cause and fix |
| --- | --- |
| Internal-mode tasks never start; image pull / log delivery times out | The endpoint security group is blocking (#567): an older stack's `EndpointSecurityGroup` admits only internal tasks. Deploy the stack again so the 443 ingress for the control process and default-mode tasks takes effect; fill `EndpointClientCidr` for other workloads in the same VPC that need the endpoints |
| "the host allow-list proxy didn't come up (…; stderr tail…)" | The proxy binds only `proxyHost` (defaulting to IMDSv2's local-ipv4) and hardcodes port 3128 (#560): an address that isn't locally bindable (the control process in a container without host networking) or a port taken by another internal repository both surface here. Pass `proxyHost` explicitly, give the container host networking, or run one internal repository per machine |
| "ECS task … wasn't ready within Ns (…); stopped" | The exec service's ready timeout (`readyTimeoutS`, default 300 seconds): slow image pulls, unreachable endpoints, a hung exec service or thin capacity all land here. Since #1254 a readiness request that never answers breaks first at its per-request timeout (the smaller of the remaining time and 30 s) and counts as a transient error — the whole step reruns; "creating the workdir … timed out" is the mkdir flavor. Check `stopCode` / `stoppedReason` with `aws ecs describe-tasks` first; raise `readyTimeoutS` for slow cold starts |
| The log shows "[sandpipe] Fargate Spot reclaimed the sandbox task (SpotInterruption)" | A normal event with `spot: true`: not an agent failure — the whole step reruns on its own (at most 5 times). Before the rerun the checkpoint (the sidecar ref `refs/sandpipe/checkpoint/<ticket branch>`) pulls the task's commits back; after the first session commit SHAs change, and a checkpoint that can't fast-forward only warns, never overwrites the branch |
| A gate command's non-zero exit reads as an ordinary gate failure | Since #569, under a custom sandbox (ECS included) a non-zero exit is an ordinary failure — no podman infrastructure probing. Exit code 137 / 124 with a `[sandpipe]` resource line in stderr is a resource limit (raise `resources` or fix the tests); anything else, debug from the gate's own output |
| `sandpipe doctor` warns the Fargate vCPU quota is unreadable, with an AccessDenied detail naming `servicequotas:GetServiceQuota` | The control process still carries an older stack's policy: the ControllerPolicy has shipped `servicequotas:GetServiceQuota` since #587. Update the stack with the latest `deploy/aws/ecs-sandbox.yaml` (`aws cloudformation deploy …`); the permission takes effect via ControllerPolicyArn once the managed policy updates |
