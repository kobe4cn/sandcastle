# sandpipe

[中文](README.zh-CN.md) | English

An unattended pipeline that turns GitHub or GitLab issues into PRs (MRs on GitLab) and merges them once tests pass, built on [`@ai-hero/sandcastle`](https://github.com/mattpocock/sandcastle).

The pipeline runs these steps in order:

1. Split tickets and write an implementation guide;
2. Schedule by dependencies and the files each ticket changes;
3. Have Claude Code implement in a sandbox (local podman, AWS ECS Fargate, or hosted Daytona), review it in a separate session, and send it back for changes when needed;
4. Run the test gate you define;
5. Merge when everything passes; otherwise leave the PR for a human.

## Requirements

- Node ≥ 22.18
- GitHub: a logged-in `gh` (`gh auth login`); GitLab: a logged-in `glab` (`glab auth login`, add `--hostname` on a self-hosted instance). The `GITLAB_TOKEN` environment variable overrides glab's keychain credentials
- A sandbox — pick one of three:
  - local podman (the default; on macOS also `podman machine start`). On the Podman sandbox Docker is not supported: image builds, resource limits, the network policy and cleanup all call podman directly. Podman can be installed alongside Docker, and the two don't interfere
  - AWS ECS Fargate, one task per ticket in your own AWS account: the host still needs podman or docker to build the image (podman first, docker as the fallback), the control process runs on an EC2 instance in the tasks' VPC with an instance role, and the optional `@aws-sdk/*` peer dependencies must be installed — see [docs/ecs-sandbox.md](docs/ecs-sandbox.md#prerequisites)
  - Hosted Daytona, one sandbox per ticket: `@daytona/sdk` (0.x) must be installed next to sandpipe — `pnpm dlx --package sandpipe --package @daytona/sdk@^0.234 sandpipe run`, or `pnpm add -D sandpipe @daytona/sdk@^0.234` and then `pnpm exec sandpipe`. The key stays on the host only (`DAYTONA_API_KEY` or `~/.config/sandpipe/daytona.env`), never in `.sandcastle/.env`. No CPU or memory limits are applied, `runPolicy: { mode: "enforce" }` refuses to start, and test services (`isolation.services`) are unsupported — see [docs/config.md](docs/config.md#optional) and [Known limitations](docs/config.md#known-limitations)
- Claude Code installed on this machine (`claude`): `sandpipe onboard` runs it locally to write PROJECT.md, and `claude setup-token` comes from it
- Claude Code credentials for the sandbox: subscribers can generate one with `claude setup-token`
- A separate forge identity for the agent: a second GitHub account (bot) whose token goes into `GH_TOKEN`, or a GitHub App (`agentApp`); on GitLab, another GitLab account's token goes into `GITLAB_TOKEN` with `agentLogin` set to its login (see [docs/config.md](docs/config.md)). The `GH_TOKEN` type matters: when the repository lives under your personal account and the bot is only a collaborator, a fine-grained token can't select the repository — use a classic token (`repo` scope) in that case; a fine-grained token works once the repository is in an organization. With a second account as the bot on GitHub, also set `agentLogin` to its login in `sandcastle.config.ts` (see [docs/config.md](docs/config.md)); doctor warns while it's unset. Your own token works but `sandpipe doctor` fails the identity check, because comment markers and the `sandcastle:trusted` label can then no longer tell you and the agent apart

## Before you start

How good Sandcastle's output is depends on how much of your intent is written down. You don't need to have it all ready: onboard helps you fill in what's missing. It writes the gaps it finds to an open questions list (projects onboarded before the list existed get one with `onboard --questions-only`), and you answer them with `/fill-project-docs`.

Project knowledge comes in three kinds:

| Kind | Can it be read from the code? | Who fills it in | Examples |
|---|---|---|---|
| Fact | Yes | The onboard agent writes it into PROJECT.md | Directory layout, commands, test framework, services the tests depend on |
| Convention | Partly | The agent drafts it, a human confirms | Code style, how tests are written, commit conventions |
| Intent | No | A human, answering in `/fill-project-docs` | Business rules, domain terms, red lines, reasons behind a design |

Tickets that only touch facts (fixing a bug, adding a field the way existing ones are added) work without these docs. Tickets that need intent that isn't written down stop and wait for a human to fill it in.

## Install

```bash
npm i -g sandpipe
# or
pnpm add -g sandpipe   # first time with pnpm: run `pnpm setup` and reopen the terminal, so its global bin directory is on PATH
```

On Linux with the distro's node, the global install directory belongs to root and `npm i -g` fails with an `EACCES` error: set a user prefix with `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to `PATH`, install node through nvm or fnm instead (they manage their own global directories), or fall back to `sudo npm i -g`.

You can also install the package from the GitHub Release: `npm i -g https://github.com/kobe4cn/sandcastle-releases/releases/latest/download/sandpipe.tgz`.

To upgrade later: `sandpipe upgrade`, then run `sandpipe update` in each project.

What you can rely on across upgrades is written down: the [compatibility and upgrade policy](docs/config.md#compatibility-and-upgrade-policy) for config and `.sandcastle/` state files, and the [known limitations](docs/config.md#known-limitations) of the current version.

## Onboard a project

In the project root:

```bash
sandpipe onboard          # detect the project, generate .sandcastle/, let claude read the code and write PROJECT.md
cp .sandcastle/.env.example .sandcastle/.env    # fill in tokens (GH_TOKEN: the agent's account, see Requirements)
git add .sandcastle .claude .gitignore && git commit -m "Onboard sandpipe" && git push   # sandboxes branch from origin/main
sandpipe doctor --fix     # check everything, creating labels and the image along the way (the first image build takes a few minutes)
sandpipe baseline         # run the full gate once against main in a sandbox
```

Two unrelated credentials are involved: `sandpipe onboard` completes `.sandcastle/PROJECT.md` by running `claude -p` locally under your own Claude Code login, while the pipeline's sandboxed agents use only `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY` in `.sandcastle/.env`. A local login-expiry warning doesn't affect the pipeline.

Then label issues with `Sandcastle` and run (with `SANDCASTLE_ONLY` the run exits once every named ticket is in a human's hands — awaiting merge, each named with its PR, stuck, or closed; tickets that can still progress on their own, e.g. waiting for CI or a blocker, keep the run waiting):

```bash
SANDCASTLE_ONLY=12 sandpipe    # only #12; without it, all labelled tickets are processed
```

The variable only sets the starting scope: each pass re-reads `.sandcastle/only.txt` (comma or newline separated, `#` lines are comments), which replaces it while the file exists, so you can change the scope without restarting. If the file can't be parsed, no new tickets are claimed until it's fixed; it never falls back to no limit. Details are in the `pollIntervalMs` / `maxIdlePolls` row of the [optional config](docs/config.md#optional).

Tickets split off a named one count as named automatically (the `## Split into` list prep writes, grandchildren included; so does a ticket whose `## Parent` names a listed one), so a big ticket keeps being worked after prep splits it; a child with no milestone of its own gets the parent's. Once a named ticket has split, the exit decision follows those children instead of the still-open parent.

Which tickets enter the pipeline, how to work only some of them, and how a team splits them is laid out in the [team guide](docs/team-guide.md).

New projects only open PRs by default and don't auto-merge (`autoMerge: false`), one ticket at a time, with the sandbox in enforce mode and the mounts and network tightened by default (see the next section). Follow [docs/onboarding-checklist.md](docs/onboarding-checklist.md) through a canary ticket and real small tickets, and loosen the limits once you're confident.

Auto-merge requires both the gate and the checks on the PR to pass. If your CI covers things the gate doesn't, consider adding them to `gate.script`; if your CI is unreliable, set `mergeRequires: { checks: "none" }` (see [docs/config.md](docs/config.md)).

## Sandbox run policy

`runPolicy` in `sandcastle.config.ts` controls what the sandbox may do. Every part is optional; see [docs/config.md](docs/config.md) for the fields:

- **Resources**: `cpus` / `memoryMb` / `pids` limits. Going over kills only that command; other tickets on the same machine are unaffected.
- **Time**: `commandS` / `stageS` / `ticketS` cap one command, one stage and one ticket by wall clock. A timeout cancels reliably and stops leftover processes along with the container.
- **Mounts**: `mounts.mode: "minimal"` makes the host `.git` read-only (only what a commit writes stays writable), and prep can't see `.env`.
- **Network**: `network.mode: "internal"` lets containers reach only allowlisted hosts (model APIs, forges, common package registries) through an egress proxy.
- **Credentials**: `credentials.allow` hands out keys per stage, injected over stdin and never on a command line; logs, notifications and forge comments are redacted.

`mode: "compat"` (the default when unset) never blocks; under `mode: "enforce"` a configured item the current sandbox provider doesn't support or hasn't verified refuses to start. Newly onboarded projects default to `enforce` with `minimal` mounts and an `internal` network (a project that reads service addresses from the host's `.env` keeps `default` for the network, with a note in the config explaining how to change it), and the gate gets neither the forge token nor the other `.env` keys (`credentials.allow.gate: []`); add the keys your tests need to the list. `sandpipe doctor` lists each item's effective value and status.

On the ECS Fargate sandbox the `pids` limit is not supported, memory / CPU are bounded by the task's Fargate size (the config must line up with the task definition to take effect), and `network.mode: "internal"` routes tasks through private subnets and an allow-list proxy on the control-process host — see [docs/ecs-sandbox.md](docs/ecs-sandbox.md#project-configuration).

To stop cleanly, send one Ctrl-C or SIGTERM: the run stops claiming new work and waits for running sessions to finish (at most `SANDPIPE_STOP_TIMEOUT` seconds, default 600) before exiting; a second signal exits at once (see [running as a service](docs/config.md#running-as-a-service)). If the pipeline stops midway anyway (a crash, a forced stop, a reboot), the next run picks up where it left off: the delivery marker on the issue is the source of truth, an open PR is reused rather than reopened, a reviewed commit that hasn't changed goes straight to the gate, and a changed one is reviewed again.

## PR acceptance

Besides turning tickets into PRs, sandpipe can also accept **PRs other people open** (ADR 0017, off by default). Set `prAcceptance: { enabled: true }` in `sandcastle.config.ts` and each scheduling pass also checks PRs that trusted authors open from this repository's branches:

1. It merges the PR into the latest base, runs the full gate, then starts a read-only session that writes an acceptance report;
2. When the PR touches front-end pages and PROJECT.md has a browser-check section, it also runs the browser check and puts the screenshots in the report;
3. The verdict goes onto the PR: a bounce posts Request changes (screenshots go in a separate comment), a hand-off to a human says why;
4. On a conflict with the base it tries one remedy: resolve the conflict in the sandbox, re-review, and push normally (no force); the remedy session always mounts `.git` read-only;
5. With `autoMerge: true`, PRs with full evidence and all checks passing merge automatically; the merge gates (protected paths, `humanMerge`, `main-broken`) still apply.

Drafts and PRs labelled `sandcastle:no-accept` are skipped. The fields are in the `prAcceptance` row of [docs/config.md](docs/config.md).

## Console

`sandpipe ui` opens a local console (bound to 127.0.0.1) for watching and steering the pipeline. Screenshots below use the built-in demo data.

**Overview**: a "needs you" inbox sorted by severity and wait time, with one next-step button per row, plus what's running, the queue, usage and limits; when the queue snapshot is stale, rows that have already ended or may be closed are flagged.

![Overview](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/overview.en.png)

**Issue detail**: every attempt of every stage on one timeline (failures hatched in red, interrupted segments marked as interrupted), with logs and the admin actions.

![Issue detail](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/issue.en.png)

**Dependencies**: an SVG graph of blocking edges and parents; cycles get an amber dashed outline.

![Dependencies](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/deps.en.png)

**Board**: five read-only columns by state — to-do, running, stuck, awaiting review, merged (the last 24 hours); the top carries four counters plus the parallel slot bar (a busy slot expands to show the newest log's last 5 lines, redacted server-side); a rules card above the columns lists the currently effective merge rules one sentence each (protected paths, the human-merge label, browser acceptance, the parallel cap, one PR per ticket; read-only); review cards carry a CI badge, +/− line counts and a link out to the PR; cards glide between columns, a just-merged card flashes a green ring and a just-stuck one shakes once with a red ring, and the counters roll to their new values (all instant under prefers-reduced-motion); on narrow screens the columns stack vertically.

**Trends**: merged PRs, median cycle time, first-pass rate and issues needing a human over 7 / 30 / 90 days (the arrow follows the change, the color says better or worse), daily lines of merged PRs and anomalies, plus failure causes by week; PRs waiting for a human review or, by policy, for a human merge count neither as failures nor as needing a human.

![Trends](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/trends.en.png)

**Factory**: the cross-project overview — the sandpipe projects registered on this machine side by side, each showing whether its controller is online, what's running, today's merges, tickets awaiting review or stuck and the 30-day revert rate, with totals on top. When a project's own console is running, its card carries an **Open console** link that opens it in a new tab (the address holds no token: sign in with the token link printed in that console's terminal); otherwise the card only shows the launch command `cd <path> && sandpipe ui`.

**Infrastructure**: execution slots — what each slot is running (issue, phase, elapsed time, the latest gate result) and why empty slots are empty (controller offline / usage limit / tickets waiting / nothing ready to start) — plus sandboxes and shared-service containers (with leftover-container / leftover-worktree reminders), plus a CI card: on GitHub each open PR's queued / running / failed / passed check counts and the oldest queued check's wait (a PR queued past 10 minutes flags amber with a hint at Actions concurrency or a full quota), on GitLab each runner's type, online / paused state and sandpipe tag with the pending-job count ("at least 100" on a full page), and with `mergeRequires.checks: "none"` just a line that merging doesn't wait for CI; the card loads when entering the page and its Refresh button re-pulls.

![Infrastructure](https://raw.githubusercontent.com/kobe4cn/sandcastle/main/docs/images/console/infra.en.png)

## Security

The sandbox policy above is one layer of the security model. It spells out what's protected (credentials, write access to the host repository, other tickets' code and databases), which attackers are assumed (malicious ticket text, injected dependencies, a steered agent), which boundary is enforced by which mechanism and config option, and how each is verified today — and, just as important, what is **not** promised: on the Podman sandbox all tickets share one host kernel and runtime user, so strong multi-tenancy, container escape, kernel vulnerabilities and side channels are out of scope. The ECS Fargate sandbox instead gives each ticket its own task and kernel; its boundary is in the [ECS sandbox section](docs/security.md#ecs-sandbox) of the security model, with the manual at [docs/ecs-sandbox.md](docs/ecs-sandbox.md). See [docs/security.md](docs/security.md).

## Multi-person collaboration: integration branches

How several people share the work and who merges into `main` is laid out in the [team guide](docs/team-guide.md). Not every ticket merges straight into `main`: a batch of changes can first gather on an integration branch and be verified together, then go live through a human-reviewed PR into `baseBranch`. The flow in brief:

1. Give tickets a target branch — a `branch:<name>` label on the ticket, or `branches` rules in the config (matching by assignee or label, see [target branches in config](docs/config.md#target-branch));
2. `sandpipe run` works as usual: the work branch is cut from the target branch, the PR is opened with it as the base, and after review and the gate Sandcastle auto-merges into the integration branch and closes the ticket with a comment (an integration branch is never auto-merged into `baseBranch`);
3. To go live, run `sandpipe promote <branch>` in the project root: it opens a PR from the integration branch to `baseBranch` — the body lists the tickets merged into the branch (number, title, each one's PR) and the commits ahead of `baseBranch`; it is **opened only, never merged** and never given any go-ahead label; an existing open PR on the same branch gets its body updated instead of a new one; a missing branch, no commits past `baseBranch`, or the branch being `baseBranch` itself errors out;
4. A human reviews that PR and merges it by hand.

## Generated files

| File | Purpose |
|---|---|
| `.sandcastle/PROJECT.md` | Project knowledge for the agent: overview, commands, testing, standards, red lines, conflict handling, commit conventions |
| `.sandcastle/sandcastle.config.ts` | How to run: installing dependencies, test isolation, the merge gate. Fields are described in [docs/config.md](docs/config.md) |
| `.sandcastle/models.json` | Which model each phase (prep / implement / review …) uses |
| `.sandcastle/.env` | Tokens, not committed |
| `.sandcastle/Containerfile` | Sandbox image |
| `.sandcastle/logs/` | Written at run time, not committed: session and gate logs (a `.log` untouched for 14 days is deleted), `usage.jsonl` usage, `events.jsonl` failure events (stage, class, redacted evidence), and the `reports/` HTML reports `sandpipe report` writes |
| `.sandcastle/artifacts/` | Written at run time, not committed: browser-check screenshots with a sha256 manifest, pruned after 14 days |
| `.claude/` | Context budget and stop hooks (blocks a session ending with unretrieved background tasks), screenshot-viewing subagent, `/prep-ticket` and `/fill-project-docs` skills |

## Commands

| Command | Purpose |
|---|---|
| `sandpipe [run]` | Run the pipeline |
| `sandpipe onboard [--no-agent] [--model <name>] [--lang zh\|en] [--verbose]` | Onboard a new project; existing files under `.sandcastle/` are not overwritten, and for this tool's files under `.claude/` that differ from the template it shows the diff and asks to keep, overwrite or save as `.new` (non-interactive: saves `.new`); the output is a short summary per stage (detect / files / agent / checks) plus a language line, the agent's notes are saved to `.sandcastle/logs/onboard.md`, `--verbose` prints the full details plus the agent's stderr and notes |
| `sandpipe onboard --questions-only [--model <name>] [--lang zh\|en] [--verbose]` | Only write the open questions list `.sandcastle/OPEN-QUESTIONS.md`, for projects onboarded before it existed; touches no other file; the agent's stderr and notes print only under `--verbose` |
| `sandpipe doctor [--fix]` | Pre-run checks; exit code 1 when anything shows ✗ |
| `sandpipe status [--json]` | Read-only local summary (no forge, writes nothing): the control-process lease (whether one holds, pid, host — this or another machine — last heartbeat), each ticket's current delivery / attempt / phase / result, and a global view (running tickets, stale deliveries left by a restarted controller on their own line — an old owner under a lease that has moved on counts neither as running nor as queued — the queue as of the control process's metrics snapshot — "unknown" when no snapshot exists — the last 24 hours' merges / stuck / per-class failures / average delivery duration, today's tokens, and the forge API quota — core / graphql / search remaining with the earliest reset, from the snapshot; when any is under 10% the run prints one ⚠ and slows idle polling until it recovers); `--json` prints one JSON object instead (the metrics fields plus `lease` / `otherHost` / `snapshotAt`; missing values are null, `stale` an empty array when there are none, the keys always present) |
| `sandpipe runs` | Read-only list of deliveries and their attempts over time (finished ones included), one line each with the last failure event's class |
| `sandpipe inspect <delivery id>` | Read-only view of one delivery: its attempts (with the environment fingerprint), its failure events, the artifact-manifest checks, the log location and which of cancel / retry / resume can run next (with `artifacts.s3` configured, artifacts missing locally are backfilled from the S3 mirror first — an unreadable project config skips the backfill); exit code 1 when the id has no local record |
| `sandpipe preview <issue> [--ttl <minutes>] [--close]` | Open the app in the ticket's live sandbox: reachable only on a random port of this machine's 127.0.0.1, behind a one-time token in the link (shown once), expiring on its own and closed together with the sandbox; `--close` revokes it early. Needs `preview`; the access log is in `podman logs` |
| `sandpipe report [<issue>]` | Read-only: render the local delivery index into a static HTML report under `.sandcastle/logs/reports/` (`<issue>.html`, or `all.html` without an issue) — every delivery and attempt with its phase, result and manifest verdict (with `artifacts.s3` configured, deliveries missing locally are backfilled from the S3 mirror first — an unreadable project config skips the backfill), the failure events (class, reason, evidence, exit code), screenshots referenced by relative path, report files like `RESULT.md`, and the session / gate log links; prints the report path (exit code 1 on a non-numeric issue, a note and exit code 0 when there is no data) |
| `sandpipe usage [<issue>]` | Read-only token usage listing (no forge, writes nothing, data from `.sandcastle/logs/usage.jsonl` only, counted as the spend caps count): one total row per ticket with a row per phase that has records (prep / implement / review / revise / fix / rebase / re-review / accept) below — the implement phase splits into first / resumed rows (records with `handoff: true` count as resumed), each with its warmup median (the context at the session's first Edit / Write / MultiEdit call or first Bash judged to write files — logs into temp dirs (/tmp, $TMPDIR, /var/tmp, /dev) don't count — `-` when there is none), with the phase's summed Stop-hook blocks (`stopBlocked`, Stop hook feedback entries) ending the row in "stop blocked N" when > 0; 0 never shows and older records count as 0 — then one total row per local day; with `spendLimit.ticketTokens` / `dayTokens` set each total row carries its share of the cap, `—` otherwise; after the table an estimate-vs-actual section (split calibration) follows when any record carries an estimate: one row per ticket carrying an estimate (criteria / Change lines / predicted lines vs implement sessions counted from non-limit-hit records / the largest context peak / budget wraps, `← over budget` on more than one session or a budget wrap), then the top 5 ticket types by over-budget tickets (code tickets only; grouped by criteria / Change lines / predicted-lines band ≤200 / ≤400 / ≤800 / >800 / unknown and fallback, each with ticket count, over-budget count and share), with verify tickets in their own group (ticket count, over-budget count and share, checks range); with an issue only that ticket's phases and days are listed, the section holding just its row without the type summary (exit code 1 on a non-numeric issue, a note and exit code 0 when there is no data) |
| `sandpipe limits [clear [<profile>]]` | View / clear usage-limit records (`.sandcastle/logs/limits.json`, the only file touched, no forge): with no arguments lists each profile's reset time and when it was recorded (plain-number records from older versions still accepted), a clear command per line; `clear <profile>` removes one record and `clear` removes all — a control process waiting on a limit rereads the file every round (≤60 s) and resumes within a minute after the clear, no restart needed |
| `sandpipe runner setup [--yes] [--reregister]` | GitLab projects only (any other forge exits 1): on the machine running the control process, start a persistent `gitlab-runner` container around Podman (named volume for config, the Podman socket mounted at /var/run/docker.sock, `--security-opt label=disable`, not privileged; an existing same-name container is reused), create a project runner via glab (`POST user/runners`, tag `sandpipe`) and register it non-interactively with the token passed through podman exec's env (never argv; docker executor pointed at the Podman socket), then `chmod 600` the in-container config.toml, run `gitlab-runner verify` and poll the API until the runner is online; the socket path resolves by platform — macOS inside the podman machine VM (`podman machine inspect` must say running; rootful vs rootless picks the path), Linux `systemctl --user enable --now podman.socket` + linger (those two steps run only after the confirm); lists what it will do and asks first (non-TTY without `--yes` refuses), already installed and online reports just that (idempotent); before reusing a local registration its `gitlab-runner verify` output is checked against GitLab's side, and a stale one errors out with the new `--reregister` flag to wipe it and start over; the token is registered for redaction on receipt and never printed. Note: the container mounts the Podman socket, which hands it the user's full Podman authority |
| `sandpipe ui [--port <port>]` | Start the local console (ADR 0018), a web page bound to 127.0.0.1 only: it shows whether the control process is online, offline or on another machine, plus token usage per profile and phase (today and the last 7 local days) and any usage limits with their reset times, refreshed by SSE every 2 seconds, plus a to-do panel of what's waiting on a human (gathered from the platform once every 2 minutes and cached, the fetch time shown on the page), a queue-and-blockers panel listing every candidate ticket's state and why it didn't start (read from the queue snapshot the control process writes after each scheduling pass; a missing, corrupt or over-15-minute-old snapshot says so on the page instead of erroring); the page also drives the ops — cancel / retry / resume a running delivery and clear usage-limit records, using the same decisions and request files as the CLI (with `source: "console"` in the files), each POST passing three gates (the cookie, the console's own Origin, a one-time nonce fetched per action) and answering 403 without writing anything when any fails, every action (rejected included) logged to `.sandcastle/logs/console-actions.jsonl`; open the printed link (it carries the token, swapped for a cookie that lasts while the process runs), Ctrl-C exits Since 1.9 the console has seven pages — Overview (a "needs you" inbox sorted by severity and wait time, with one next-step button per row), Issues (each issue's timeline and logs), Dependencies (an SVG graph of blocking edges), Board (five read-only columns by state — to-do, running, stuck, awaiting review, merged in the last 24 hours — with CI badges, +/− line counts and a link out to the PR on review cards), Trends (first-pass rate, cycle time, failure causes over 7 / 30 / 90 days), Infrastructure (execution slots: what each slot is running and why empty slots are empty; sandboxes and shared-service containers, with leftover-container / leftover-worktree reminders; a CI card summing GitHub checks per open PR — queue waits flagged past 10 minutes — or GitLab runners and pending jobs) and Settings — plus a ⌘K command palette, light and dark themes, and confirm dialogs for the admin actions (release a parked PR, pause an issue); the Overview page also dispatches in one sentence — write what should be done, preview, confirm, and the ticket is filed under the host's identity and appended to the named scope (on by default for a loopback listen, remotely only with `console.dispatchOnRemote: true` in the project config; #1327); untrusted text from issues and logs is sanitized and redacted before it is shown (ADR 0020). |
| `sandpipe projects add <path> [--name <name>] \| remove <path> \| list` | Maintain the local project registry `~/.config/sandpipe/projects.json` (under `XDG_CONFIG_HOME` when set) — the factory overview's data source: `add` resolves the path to its real absolute one first (symlinks resolved), so one directory reached through a symlink — or spelled both `/var` and `/private/var` on macOS — counts once, and requires an existing sandpipe project (the directory has `.sandcastle/sandcastle.config.ts`), erroring on a missing path, a non-project directory or a duplicate; `remove` drops it by the same rule; `list` shows display names and paths, flagging directories that no longer exist; a corrupt or malformed registry errors out (exit code 1) and is never overwritten |
| `sandpipe cancel <delivery id>` | Stop a running delivery's current attempt, keeping all evidence (branch, artifacts, logs, delivery state; the worktree stays only with uncommitted changes); idempotent — an already cancelled / ended delivery or a repeated cancel just notes it (exit 0), and with no control process running it says so (exit 0); an unknown id exits 1 |
| `sandpipe retry <delivery id>` | Open a new attempt of the same delivery, the old attempt's records kept (its history file is never overwritten, so `runs` shows both); writes one retry-request file consumed by the control process (the running one, or the next run) and reruns from the start — no forge writes, no label changes; a running delivery asks to cancel first (exit 1), an ended or superseded delivery exits 1, a repeat request only notes (exit 0) |
| `sandpipe resume <delivery id>` | Resume this delivery on the existing resume path with the attempt number unchanged; validates the local state first — this ticket's current delivery, not ended, at an allowed checkpoint (implement / review / gate / pr), not running — and only then writes the resume-request file; a failed check exits 1 with the reason, a repeat request only notes (exit 0) |
| `sandpipe gc [--dry-run]` | Reclaim this tool's stale local resources (no forge): this repo's sandcastle containers (all of them without a valid run lease, only the exited ones under a valid lease) and service containers (any past their `sandpipe.expires`; another owner's only when this repo has no valid run lease) plus artifacts, first-level logs, delivery history and request files past 14 days — a current delivery's files, other repos' containers and mismatched names are never touched; `--dry-run` only lists the candidates (kind / target / reason) and removes nothing |
| `sandpipe baseline` | Run the full gate once against `origin/main`, report only |
| `sandpipe promote <branch>` | Open a PR from an integration branch to `baseBranch` (opened only, never merged; for a human to review): the body lists the tickets merged into the branch and the commits ahead of `baseBranch`; an existing open PR on the same branch gets its body updated only |
| `sandpipe todo [--scope …]` | Read-only to-do list of what's waiting on a human — stuck, pr-open (with the PR link), needs-triage and main-broken tickets: each item carries a link, the action to take and how long it has waited, and anything past 24 hours sorts first and gets flagged; the scope applies (repo-wide tickets like main-broken escape it) and with no scope set everything shows; the waiting start comes from the matching notification event in `.sandcastle/logs/events.jsonl`, falling back to the issue's updated time |
| `sandpipe notify --test` | Send one test notification to each configured target, reporting per target; URL and secret are only checked for presence, never echoed |
| `sandpipe update` | Refresh this tool's files under `.claude/` to the current version, asking the same way as onboard when one differs from the template; refreshes the global skill too if installed |
| `sandpipe skill` | Install `/prep-ticket` into `~/.claude/skills/` so it works in repos without sandcastle (it shadows the project copy; `update` refreshes it too) |
| `sandpipe upgrade` | Install the latest version |
| `sandpipe --version` | |

Both GitHub and GitLab are supported. On GitLab there is no Request changes: a reviewer sends a PR back with a `/sandcastle` comment. Trusted authors are project members with Developer (30) or above. GitLab checks need an online runner available to the project (project, group or shared): `sandpipe runner setup` starts one around Podman on the machine running the control process, and `sandpipe doctor` warns when none is online (details, including the podman.sock risk, in the "Known limitations" section of docs/config.md).

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). The `sandpipe` name is not licensed for use as a trademark (Apache-2.0 §6).
