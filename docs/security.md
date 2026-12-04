# Security model

[中文](security.zh-CN.md) | English

sandpipe runs agents in sandboxes and merges PRs on its own. This document is its threat model: which assets are protected, which attackers are assumed, which isolation boundary is enforced by which mechanism and config option, how each is verified today, and — just as important — what is explicitly not promised. The decision itself is recorded in [ADR 0012](adr/0012-isolation-threat-model.md); the field-by-field sandbox run-policy reference is the `runPolicy` section of [docs/config.md](config.md).

## Assets

- **Credentials**: the Claude token (`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`), the forge token (`GH_TOKEN` / `GITLAB_TOKEN`, or an agentApp installation token), the notification webhook URL, and the aws credentials when `artifacts.s3` is set — all in `.sandcastle/.env` and the host process's memory.
- **Write access to the host repository**: `.git` hooks and config (rewritten hooks execute the attacker's code on the host the next time it runs git), `refs/remotes/origin/main` (moved refs make the host compute the wrong change range), and files in the host checkout.
- **Other tickets' code and test data**: the worktrees and gitdirs of parallel tickets, and other tickets' tenants in the shared test services.
- **Acceptance artifacts**: the browser-check screenshots and their manifest — the merge verdict relies on them.

## Attackers

- **Malicious ticket content**: on a public repository, ticket titles, bodies and comments are injection entry points (ADR 0006); the goal is to steer an agent into loosening its own boundaries or pushing a malicious change past the merge gate.
- **Injected dependencies**: packages installed into the sandbox during install may be poisoned (build scripts, postinstall); injected code runs inside the sandbox, within reach of the mounted files and the sandbox env.
- **A steered agent**: prompt injection may talk an agent into editing protected config, pushing changes into protected paths, or smuggling credentials out. The threat model assumes an agent can be steered, not that it always behaves.

## Isolation boundaries

Each boundary's mechanism, the config option behind it, how it is verified today, and the automated probe covering it (the verification column lists unit-test files; the probe column lists real-container tests under `test/probes/` that are skipped by default and run by a human with `SANDPIPE_PROBES=1` on a Podman host during overall acceptance — boundaries marked — have no probe yet):

| Boundary | Enforced by | Config | Verified today | Automated probe |
|---|---|---|---|---|
| Cross-ticket files | one worktree per ticket; under `mounts.mode: "minimal"` the host `.git` is read-only as a whole, with only what a commit writes layered back writable — objects, logs, this ticket's refs directory and this worktree's gitdir; other tickets' gitdirs stay unwritable (#359 removed the upstream writable anchor) | `runPolicy.mounts.mode` | `test/sandbox-mounts.test.ts` (the minimal-mounts case asserting other tickets' gitdirs are not writable) | `test/probes/cross-ticket.test.ts` |
| Cross-ticket databases | one tenant per ticket: a PostgreSQL database plus same-named role, a Redis ACL user plus key prefix, names derived from the repo hash, ticket number, a timestamp and a random suffix; tenant passwords live only in the control process's memory, SQL and ACLs go in over stdin | `isolation.services` | `test/sandbox-services.test.ts` (parallel tickets get pairwise-distinct names; no password on any argv) | `test/probes/cross-ticket.test.ts` |
| Host network | under `network.mode: "internal"` the container joins only an internal network with no outbound route and reaches allowlisted hosts on port 443 through an egress proxy; direct IPs, external DNS and the host gateway have no route; test services publish no ports to the host (ADR 0011) | `runPolicy.network.mode` | `test/sandbox-network.test.ts` (any request outside the allow-list gets a 403; doctor reports the network scope) | `test/probes/network-credentials.test.ts` |
| Credentials staying put | no managed key in the container env, no credentials in files (prep's `.env` is covered with `/dev/null`), none on process command lines (per-stage injection over stdin), none in the model input (the credential lines are turned into a pipe once read, #369); everything leaving the pipeline is redacted | `runPolicy.credentials`, `redactOutput`, `agentApp` | `test/sandbox-credentials.test.ts`, `test/models.test.ts`, `test/redact.test.ts` | `test/probes/network-credentials.test.ts` (env / file / process argv), `test/probes/model-input-protected.test.ts` (model input) |
| Injection pushing into protected paths | a ticket whose final diff hits `protectedPaths` is never auto-merged and stays a PR for a human; the sources that decide merges (`src/sandbox/`, `src/trust.ts`, the forge comment filter, `protected-paths`) are themselves protected and need `sandcastle:allow-protected` from a human; a diff that can't be fetched also stays a PR (fail-closed); comments and markers count only from trusted authors | `protectedPaths`, `trustedAuthors` | `test/protected-paths.test.ts`, `test/trust.test.ts` (tickets opened by the agent identity are untrusted) | `test/probes/model-input-protected.test.ts` |
| Artifact manifest | browser-check screenshots carry a sha256 manifest: it is verified right after being written, where a failure only records an incomplete event and doesn't block the check (the manifest is evidence); it is verified again when resuming a merge, where a failure means last run's pass is not reused and the ticket goes back to build for re-verification; a tampered file or a corrupt manifest is reported. Manifest signing (telling "file changed" from "manifest swapped", #410) is planned — until it lands, defense against manifest replacement is not promised | none (automatic) | `test/artifacts.test.ts` (a one-byte change, a corrupt manifest and a missing manifest all fail verification) | none |

Newly onboarded projects get the tightened policy by default:

```ts
runPolicy: { mode: "enforce", mounts: { mode: "minimal" }, network: { mode: "internal" } }
```

## ECS sandbox

The ECS Fargate sandbox runs each ticket as a task in your own AWS account instead of on the local Podman host (decision: [ADR 0015](adr/0015-ecs-fargate-sandbox.md); manual: [ecs-sandbox.md](ecs-sandbox.md)). What its boundary is made of:

- **One Fargate task per ticket, no shared kernel**: each ticket gets its own task (a Fargate microVM), stopped when the ticket ends — tickets don't share a kernel or a runtime user the way Podman tickets share the host (ADR 0015).
- **Exec-service token**: each task gets a fresh 32-byte random token; only its sha256 (`SANDPIPE_EXEC_TOKEN_SHA256`) enters the task environment. The plaintext stays in the control process's memory and only ever goes into the Authorization header, plus one copy in a file only this user can read outside the repository (`${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens/<task ID>`, 0700 directory / 0600 file) for `sandpipe preview` on the same machine and user, removed on close and orphan reclaim (`src/sandbox/ecs.ts` file header).
- **Sandbox env stays out of RunTask**: a RunTask request is recorded verbatim by CloudTrail and readable through `ecs:DescribeTasks`, so the sandbox's environment variables stay in the control process and ride each `/exec` request body over the tokened channel; only the token sha256, `SANDPIPE_EXEC_IDLE_MS` and, in internal mode, the proxy variables enter the task's environment (`src/sandbox/ecs.ts` file header).
- **AWS credentials never enter the task**: the control process authenticates through the EC2 instance role (the host's default credential chain); the automatically registered task definition sets no task role, and the stack grants the task only an execution role (pull the image, write logs) — ADR 0015, `deploy/aws/ecs-sandbox.yaml`. `AWS_*` keys you write into `.sandcastle/.env` yourself ride the sandbox env like any other key: gate them with `runPolicy.credentials.allow`.
- **internal mode**: tasks go to private subnets with no public IP; egress reaches only the allow-list proxy on the control-process host (port 3128) and the optional VPC endpoints (ADR 0015).
- **No orphaned billing**: on SIGINT / SIGTERM the control process stops this run's tasks, and the exec service self-exits once it has no in-flight request and has seen none for `runPolicy.timeouts.ticketS` (default 3600 seconds), ending the task (`src/sandbox/ecs.ts` file header).

## Out of scope

- **Strong multi-tenancy**: on the Podman sandbox, all tickets share one host (VM) kernel and one runtime user; don't run mutually distrusting tenants on one sandpipe instance. The ECS sandbox separates tickets by Fargate microVM, but credentials and write access to the repository still concentrate in the same control process, so it is not a green light for mutually distrusting tenants either (ADR 0015).
- **Container escape and kernel vulnerabilities**: container isolation rests on the kernel; a compromised kernel or an escape is out of scope.
- **Side channels**: parallel tickets on one machine may infer things about each other from resource usage and timing.
- **A compromised host**: once the host itself falls (credentials, SSH, other processes), the boundaries inside it mean nothing.
- Mount and network items flagged ⚠ in `sandpipe doctor`, and items marked unsupported or unverified, are the parts not in force yet.

## Further reading

- [ADR 0003 protected paths hold auto-merge](adr/0003-protected-paths.md), [ADR 0004 self-hosting version isolation](adr/0004-self-hosting-version-isolation.md), [ADR 0006 trusted ticket sources](adr/0006-trusted-ticket-sources.md), [ADR 0008 sandbox-boundary code is protected](adr/0008-sandbox-boundary-protected.md), [ADR 0011 test services: network, ownership and reclamation](adr/0011-test-services-network-and-ownership.md), [ADR 0012 the isolation threat model](adr/0012-isolation-threat-model.md), [ADR 0015 ECS Fargate sandbox: one task per ticket, the control process in the same VPC](adr/0015-ecs-fargate-sandbox.md).
- The `runPolicy` section of [docs/config.md](config.md): fields, the three capability states (implemented / unsupported / unverified) and defaults.
- [ecs-sandbox.md](ecs-sandbox.md): the ECS Fargate sandbox manual — prerequisites, stack deployment, configuration, cost control.
