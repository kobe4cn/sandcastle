# Project config: `.sandcastle/sandcastle.config.ts`

[中文](config.zh-CN.md) | English

`onboard` generates it from what it detects. Only `install`, `isolation` and `gate` are required; everything else has a default.

```ts
import { defineProject, readHostEnv, runHostScript, toContainerHost, withDbSuffix } from "sandpipe";

export default defineProject({
  install: { onSandboxReady: "pnpm install --frozen-lockfile" },
  isolation: {
    // A separate test database or prefix per ticket, so parallel tickets don't wipe each other's tables. runId is the ticket number; the fallback check on main uses "main"
    // .env has DATABASE_URL=postgres://test@localhost/shop_test; the sandbox gets postgres://test@host.containers.internal/shop_test_i<runId>
    env: (runId) => ({
      DATABASE_URL: withDbSuffix(toContainerHost(readHostEnv(".env").DATABASE_URL ?? "postgres://test@localhost/shop_test"), `_i${runId}`),
    }),
    // Reclaim this ticket's resources on the host after the sandbox closes (drop databases etc.). Failures are only logged
    cleanup: async (runId) => {
      await runHostScript("node", ["scripts/drop-test-db.js", `_i${runId}`], `#${runId} cleanup failed`);
    },
  },
  gate: {
    script: ({ baseRef }) => "pnpm typecheck && pnpm lint && pnpm test",
    testFile: /test\/\S+\.test\.ts/,
    typecheck: "pnpm typecheck",
  },
});
```

`import "sandpipe"` doesn't need the package installed in the project; at runtime it resolves to the `sandpipe` you installed.

## Required

| Field | Description |
|---|---|
| `install.onSandboxReady` | Command that installs dependencies once the sandbox is ready (runs in a linux container) |
| `install.copyToWorktree` | Optional. Paths copied from the host into the worktree to avoid installing from scratch |
| `install.cache` | Optional. `{ paths: [...] }` turns on the dependency cache: the listed paths are no longer copied from the host into the worktree (only packages installed in the container's linux environment are cached), are restored from the user cache directory by the linux cache key, and are saved back after a successful install — only from a trusted worktree (the cached paths didn't exist before the install, no commits ahead of the base branch, a clean working tree), so a ticket branch's install scripts can't poison the cache. Delete the cache directory or drop this setting to return to cold installs |
| `isolation.env(runId)` | Environment variables passed into the sandbox: a separate test database, key prefixes, etc. |
| `isolation.cleanup(runId)` | Optional. Reclaims this ticket's test resources after the sandbox closes |
| `isolation.hostEnvFiles` | Optional. Env files the config reads on the host (relative to the project root, e.g. `[".env", ".env.test"]`); `sandpipe doctor` warns when any is missing. When absent, doctor scans the config source for quoted `.env` / `.env.*` paths (ignoring ones under `.sandcastle/` and `*.example` / `*.sample`) |
| `gate.script({ baseRef })` | The merge gate, run in the sandbox with `sh -c`; exit code 0 means pass |
| `gate.testFile` | Regex for test file paths, used to pick failing files out of the gate output |
| `gate.typecheck` | The only command run after rebasing a PR that is waiting for review |
| `gate.services` | Optional. Services the gate depends on, `[{ name, host, port }]` (e.g. `[{ name: "postgres", host: "localhost", port: 5432 }]`). `sandpipe run` connects to each over TCP once at startup and exits with an error naming the service and `host:port` if any is unreachable; `sandpipe doctor` prints one ok / fail line per service. `host` is an address the host machine reaches directly |

Gate script output conventions (optional; used to select tests by dependency and detect flaky failures):

- Print a line `GATE_TIER: selected …` to say only dependency-selected tests ran; without it the run counts as the full suite.
- When the environment variable `GATE_FULL=1` is set, the full suite must run (`baseline` and the fallback check on main set it).
- When failing files pass on a solo rerun, print `GATE_FLAKY`. List the rerun files before it and the summary of the first failure after it. The pipeline opens `flaky` tickets for those files.
- When a service the gate depends on is unreachable (non-zero exit code and an output line matching `ECONNREFUSED`, `getaddrinfo ENOTFOUND` / `EAI_AGAIN`, `Cannot connect to the Docker daemon` / `Cannot connect to Podman`), the terminal prints that line, no fix session is opened, it doesn't count as a failure, and the whole step reruns later; if it's still unreachable once retries run out, the ticket is marked stuck with a comment naming that line. Add the project's own connection errors with the optional `gate.envErrorPattern` (a regex, e.g. `/MongoServerSelectionError/`). `No test files found` and ordinary assertion failures don't count.
- When a gate command is killed by the memory / PID / per-command time limit (stderr carries the `[sandpipe]` line with `runPolicy.resources.` / `runPolicy.timeouts.` — e.g. 137 with a resource line, 124 with a commandS line), no fix session is opened, it doesn't count as a gate failure, and the ticket is marked stuck right away with a comment naming that line; the second gate after a fix takes the same path. Raise the matching `runPolicy` field, remove the stuck label and rerun.
- Output is parsed line by line as plain text, with ANSI escape codes stripped. The gate sets `NO_COLOR=1` / `FORCE_COLOR=0` by default; to get colors back, set `NO_COLOR: ""` in `gate.env`. When the gate script greps its own failure lines, do not rely on color codes.

## Isolation helpers

Exported from `sandpipe` for `isolation.env` / `cleanup`. The config is imported on the host, so they run on the host; relative paths resolve against the project root.

| Function | What it does |
|---|---|
| `readHostEnv(files, projectRoot?)` | Reads one or more host env files (e.g. `[".env", ".env.test"]`) and merges them, later files overriding earlier ones. Missing files are skipped, never an error |
| `toContainerHost(value)` | Replaces `localhost` / `127.0.0.1` with `host.containers.internal`, so the sandbox can reach services on the host |
| `withDbSuffix(url, suffix)` | Appends a suffix (e.g. `` `_i${runId}` ``) to the database name or prefix. Keeps the query (`?authSource=admin`) and a trailing `/`; values without `://` are concatenated as is. Throws when the URL has no database name, instead of letting tests hit the dev database |
| `runHostScript(command, args, label)` | Runs a cleanup script on the host. Returns stdout on success; on failure logs one warning (`label` plus the first 500 characters of stderr) and returns `undefined`. Never throws |

## Browser check

For a project with a web UI, the agent starts the dev server in the sandbox and clicks through the changed pages in a browser only when PROJECT.md has a Browser check section. Without it (a section holding only HTML comments counts as missing), tickets that change pages are left as PRs for a human; when a web UI is detected or `browser.pagePaths` is set, both `sandpipe run` at startup and `sandpipe doctor` warn. With it, a ticket that changes pages (the diff hits `browser.pagePaths`, there is a `.browser-check/`, or the reviewer's `browser-check` is `done` / `missing`) only auto-merges when: there is at least one screenshot; `RESULT.md` exists, has no ❌ / ⚠ in its list / table rows, and every screenshot it references exists; the reviewer's `browser-check` is `done` (the reviewer looks at the screenshots itself, gives a per-step `<browser-verdict>` against the ticket's Browser check, and only says `done` when every step is ✅ and agrees with `RESULT.md`), and the reviewer's per-step `browser-verdict` is present with no ❌ / ❓ rows (a `done` without it, or with such rows, blocks even when `RESULT.md` is all ✅). Anything missing leaves the PR open, with each item listed in the terminal and a PR comment. The check is taken at the end of implement: if revise or fix later changes files matching `browser.pagePaths` (diff from the commit at the check to HEAD), the screenshots are out of date and the PR is left open; after a resume (no recorded commit) or when that diff can't be read, it's treated as out of date too. If the agent resolving conflicts in the rebase fallback touches pages (conflicting files plus files newly appearing in the diff), the branch isn't pushed and the PR is left open. Changes that don't touch pages keep the check valid. The browser check is not redone automatically; a human rechecks. When pages changed but the ticket's implementation guide has no `- **Browser check**` item, the PR's Browser check section and a PR comment suggest adding a prep rule. The PR's Browser check section shows the reviewer's verdict first (the reviewer's `<browser-verdict>`, or a note that none was given), then the implementer's self-check (`RESULT.md`). The implementer also turns the ticket's Browser check steps into Playwright tests committed to the repository: they wait for the page to settle (element visible or actionable, network idle or a specific response, web-first assertions) instead of fixed delays (`waitForTimeout` / sleep); where the tests live and how to run them alone follows the Browser check section (the template's comment reminds you to write the e2e directory and the single-run command). The review treats "pages changed but no matching test committed" and "a fixed delay standing in for waiting" as problems to fix and sends the ticket back to the implementer. A project counts as having browser e2e when its Browser check section spells out the e2e directory and the single-run command, or the repository already holds e2e tests; when neither is true implement skips writing the tests (it installs nothing and creates no e2e config, still does the browser check, and ends `RESULT.md` with a plain line saying the project has no browser e2e), and review skips the same check instead of sending the ticket back over the missing tests.

The Containerfile onboard generates installs playwright-cli and Chromium whether or not the project has a web UI. onboard first reads the project's existing acceptance material (README, test notes, old `.sandcastle` prompts, scripts under `scripts/` that create acceptance data); if it can piece together the four steps below it writes this section, otherwise it lists what's missing (dev server start command and port, how to create acceptance data, how to log in and with which account, the variables the dev server needs) in the open questions list. When a backend project adds a frontend: add this section to PROJECT.md (following the example below) and set `browser.pagePaths` (see Optional); the sandbox already has the browser.

- **Put the dev server's variables in `isolation.env`**: every variable the dev server reads in the sandbox (database, session secret, object storage, etc.) must be in what `isolation.env` returns, or it won't start. Read them from the host env files with `readHostEnv` from the previous section, and pass values that point at local services through `toContainerHost`.
- **Use a separate database**: as for tests, add a `` `_i${runId}` `` suffix to the database name with `withDbSuffix`, so acceptance data never touches the dev database and parallel tickets don't wipe each other's tables (see the example at the top).
- **Acceptance data**: make the first step of this section the command that creates data (seed script, accounts); fixed setup steps for the human's acceptance go in `acceptancePrep` (see Optional).
- **How to write it**: spell out commands, port and accounts in four steps: prepare data, start the server in the background and wait until it responds, log in, check the log. If you aren't sure it can start in the sandbox, leave the section out for now; doctor keeps reminding you.

Example (replace the commands, port and accounts with the project's own):

```markdown
## Browser check

1. Prepare: `pnpm db:seed` (creates the `admin@example.com` / `password` account).
2. Start the server: `pnpm dev --port 3000 > /tmp/dev.log 2>&1 &`, and wait until `curl -s -o /dev/null http://localhost:3000/login` succeeds.
3. Log in: `playwright-cli open http://localhost:3000/login`, log in with the account above; it only counts once the address leaves `/login`.
4. To find errors, `grep -n -i error /tmp/dev.log`.
```

When the project has Playwright e2e (onboard detects a `playwright.config.{ts,js,mjs,cjs}` in the root, or a `test:e2e` / `e2e` script in package.json), onboard appends the e2e command to the end of `gate.script` so the merge gate runs it: broken pages are caught even when the diff misses `browser.pagePaths`. The Playwright baseline screenshot directory (`-snapshots/`) goes into `protectedPaths` at the same time — a ticket updating a baseline stays a PR for a human to confirm instead of auto-merging. When existing e2e isn't detected (the script isn't named `test:e2e` / `e2e` and there's no playwright config in the root), append the e2e command to the end of `gate.script` by hand; the dependency to install is `@playwright/test` (a devDependency). When the project has pages but the gate runs no e2e, both onboard's detection summary and `sandpipe doctor`'s "Browser e2e" check hint how to wire it up. Running e2e in the gate:

- The dev server is started inside the gate by Playwright's `webServer` config; `gate.services` only does a TCP preflight on the host and starts nothing. Services the e2e run depends on (a database, …) go into `gate.services`, and the sandbox must be able to reach them: pass values pointing at local services through `toContainerHost` in `isolation.env` (see "Isolation helpers" above).
- The sandbox image ships Chromium (`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`) but not `@playwright/test`; on a version mismatch, add `playwright install chromium` to `install.onSandboxReady`.
- Failing spec paths must be recognizable by the `gate.testFile` regex for the fix and flaky reruns to work (node's default `\S+\.(test|spec)\.[cm]?[jt]sx?` already covers `e2e/xxx.spec.ts`).
- Don't add the e2e command to `gate.typecheck` (it only runs when a rebased PR is left for review).

## Optional

| Field | Default | Description |
|---|---|---|
| `autoMerge` | `true` | When `false`, even tickets that pass everything are left as PRs for a human to merge (onboard generates `false`, see onboarding-checklist.md) |
| `mergeRequires` | `{ checks: "all", timeoutMinutes: 30 }` | What auto-merge waits for besides the gate: `checks` is `"all"` (every check on the PR must pass), `"required"` (only required checks) or `"none"` (the gate alone, for projects whose CI is unreliable). A PR with no checks doesn't block the merge. When a check fails, or checks are still running after `timeoutMinutes` minutes, the PR is left open (`sandcastle:pr-open`) with a comment listing the checks. While waiting, the ticket doesn't hold an implementation slot |
| `language` | `"zh"` | Language for issues, PRs and comments, `"zh"` or `"en"`: the script's fixed texts (PR bodies, comments, auto-opened tickets) and what the agent writes follow it, and the three acceptance-notes headings are checked in that language. The terminal output follows it too (set `SANDPIPE_LANG=zh\|en` to override; without a project config it follows `LANG`). Commit message language comes from the Commits section of PROJECT.md. onboard picks it from `--lang`, or else from the recent commit messages; with fewer than 5 commits, from the main language of the project docs (the PROJECT.md draft notes that it was inferred) |
| `maxParallel` | 2 | How many tickets are implemented at once; the limit depends on the services the tests use and the machine load |
| `remote` / `baseBranch` | `origin` / `main` | |
| `forge` | `githubForge()` | The forge that talks to the hosting platform. When the remote is GitLab, onboard generates `gitlabForge()`: the token in `.env` is `GITLAB_TOKEN` — a personal or project access token with the `api` scope and at least Developer access to the project. It must be another user's token or a project access token, not the same account as the host `glab` (doctor checks this); also set `agentLogin` to that token's username |
| `agentApp` | none | The GitHub App the sandboxed agent acts as, replacing `.env`'s `GH_TOKEN`: `{ appId, installationId, privateKeyPath, botLogin }` — a missing or wrongly typed field is a config error; `privateKeyPath` is a host path (a leading `~` expands to the home directory). When set, the host signs an installation token scoped to this repository with the App's private key and hands a fresh one to every agent session (Claude and third-party profiles alike) over stdin, ahead of the prompt: neither the private key nor the minted token ever enters the container, and `GH_TOKEN` is blanked in the container env, so a stale value left in `.env` can't reach a session. Unset, nothing changes: `.env`'s `GH_TOKEN` keeps being used as before |
| `agentLogin` | `agentApp.botLogin` | The agent's login on the forge, always lowercased: taken from `agentApp.botLogin` when unset; on GitLab, where there is no App, configure it on its own. doctor warns and hands over the value to fill in when it's unset or doesn't match the token's login |
| `mergeMethod` | `rebase` | |
| `mainCheckEvery` | 4 | After every this many merged tickets whose gate selected tests by dependency, run the full suite once on main |
| `implementMaxSessions` | 3 | Maximum fresh implement sessions per ticket |
| `reviseMax` | 2 | Maximum times the reviewer sends a ticket back |
| `contextBudget` | 150000 | Context budget per session (tokens) |
| `agentIdleTimeoutS` | 2400 | How long without output before the agent counts as stuck |
| `pollIntervalMs` / `maxIdlePolls` | 10 minutes / 12 | Scheduling interval; how many idle polls in a row end the run. `Infinity` means run forever (no idle exit) — use it when running under a daemon (systemd / launchd): stopping the service sends SIGTERM, which winds down like Ctrl-C with exit code 143 |
| `preflight.minFreeGb` | 5 | Disk preflight threshold: minimum free space (GB) for the working directory and the container storage (podman's GraphRoot). `sandpipe doctor` prints one line each: enough ✓ names the free space; below the threshold ✗ names free / threshold with cleanup commands (`podman image prune`, `podman system prune`, `git worktree prune`); an unmeasurable path only ⚠ (e.g. under macOS's podman machine the GraphRoot is inside the VM, so the host can't measure it). The container storage isn't checked when the config sets its own `sandbox`. `sandpipe run` checks it every pass too and pauses new sessions while it's below |
| `spendLimit.ticketTokens` | no cap | Per-ticket spend cap (tokens): before each session starts (implement, review, rebase, re-review and prep alike), every record of this ticket in `usage.jsonl` is converted to tokens and summed — per record its `models` (per-model totals, subagents included) when present, otherwise the main line; input, cache write, cache read and output are summed (cache reads are often an order of magnitude larger, so set the cap with that in mind), and `limited` records and third-party profiles count too, across runs and restarts. At or over the cap no further session opens: the ticket is labelled `sandcastle:stuck` with a comment naming the spend and the cap and advising raising the cap before removing the label (without raising it, the next session stops again right away); a session already running is never cut short — the next one just doesn't start; `sandpipe doctor` shows the caps and today's spend |
| `spendLimit.dayTokens` | no cap | Daily spend cap (tokens): by the running machine's local date, every record in `usage.jsonl` from today (all tickets, all phases — counted the same way as `spendLimit.ticketTokens`) is summed. At or over the cap no new sessions open: the scheduling preflight pauses the pass (no stuck label; the terminal names the day's spend, the cap and the resume time), and a ticket waiting for its next session holds its slot until midnight; a session already running is never cut short — it finishes. Prep doesn't sleep to midnight while holding the host lock either: over the cap the rest of the pass's prep is skipped. It recovers on its own after local midnight (computed on the calendar, DST-safe, not by adding 24h); `sandpipe doctor` shows the caps and today's spend |
| `labels` | see below | Rename labels |
| `sandbox(env)` | podman | Swap the sandbox implementation (a `@ai-hero/sandcastle` SandboxProvider). Pass `env` into the container as-is: it blanks the Claude credentials so third-party profile sessions can't read them |
| `runPolicy` | `{ mode: "compat" }` | Sandbox run policy: `{ mode: "compat" \| "enforce", resources: { cpus, memoryMb, pids }, timeouts: { commandS, stageS, ticketS }, mounts: { mode: "default" \| "minimal" }, network: { mode: "default" \| "internal" }, credentials: { allow: { <phase>: [key names] } } }`, all fields optional; `cpus` accepts positive decimals, the other numbers must be positive integers. Unset equals `{ mode: "compat" }` — exactly today's behavior: `compat` never blocks. The shape is validated up front: unknown fields in `runPolicy` or its sub-objects, an unrecognized enum value, or a non-positive-integer number, or a `credentials.allow` value that isn't an array of strings, is a config error before `run` / `doctor` starts, naming the field path (e.g. `runPolicy.resources.memoryMb`, `runPolicy.credentials.allow.review`). `credentials.allow` is the per-phase credential allow-list (phase set prep / implement / review / revise / fix / rebase / re-review / gate, covering non-agent stages like the gate run): a phase written in `allow` gets only the listed keys (keys outside the full credential set are ignored), unwritten phases get the full set, and the container-level env may keep only keys that every phase allows; leaving it unset or empty gives every phase the full set — exactly today's behavior. With the list configured the narrowing is in force: keys excluded by any phase are overridden with empty strings in the container-level env, and agent sessions and gate commands (the post-rebase typecheck and the main fallback check included) get only their phase's allowed keys — injected over stdin so no credential value appears on any command line — while managed keys the phase doesn't allow are `env -u`'d; install (the `onSandboxReady` dependency install) can only get the container-level keys (the keys every phase allows). `doctor`'s run-policy section also lists the allowed key names, one line per phase, names only with no values (what's listed is what the phase is allowed, not a guarantee the container holds a value). Each configured field is then classified per the sandbox provider (`src/sandbox/capabilities.ts`) into one of three states: implemented (`timeouts.idle`, whose value comes from `agentIdleTimeoutS`; `resources.cpus` / `memoryMb` / `pids`, `timeouts.commandS` / `stageS` / `ticketS`, `mounts.mode`, `network.mode` and `credentials.allow` on the default Podman), unsupported (anything else on the default Podman) or unverified (a custom `sandbox`, `credentials.allow` included — the injection relies on exec's stdin, which a custom provider isn't guaranteed to support). Resource limits apply in both compat and enforce once configured: with `memoryMb` or `pids` set, the default sandbox switches to the in-repo Podman provider (`src/sandbox/podman.ts`), whose containers get `--memory` (with `--memory-swap` equal, so swap can't sidestep it), `--pids-limit` and `--init` (reaps orphans so zombies don't fill the PID quota); with only `cpus` set, the upstream provider's `--cpus` is used as before. A command that hits a limit is killed, and a "resource limit hit: memory / process count" line is appended to its stderr and the host log; other tickets running in parallel are unaffected; a gate that hits a resource limit opens no fix session — the ticket is marked stuck right away (the comment names that line), and after the limit is raised the stuck label is removed to rerun. Disk has no hard quota: the workspace is a bind mount outside the container's writable layer, so free space is monitored by the preflight `minFreeGb` instead. Time limits run on wall-clock time, so an agent that keeps printing still gets stopped (the idle timeout `agentIdleTimeoutS` stays as is): `commandS` bounds each command in the sandbox (gate commands, git, every agent invocation) — on timeout the command's process group and every marked process (setsid escapees included) get TERM inside the container, whatever is left after 10 seconds gets KILL, and anything still alive stops the container; the command returns exit code 124 with the reason at the end of stderr. `stageS` bounds each stage (one agent session, or one whole gate run excluding queueing) and `ticketS` one build attempt of a ticket (from creating the sandbox to the end of the gate; landing isn't counted); these two cancel the running session and stop the container, and the ticket is marked stuck with a comment naming the level, the stage and the limit. With any time limit configured the default sandbox switches to the in-repo Podman provider as well. `mounts.mode: "minimal"` narrows the mounts (also via the in-repo provider): in a ticket's stages (implement / review / revise / fix / re-review / gate / rebase) and the main fallback check the host `.git` is read-only as a whole, with only what commits write — `objects`, `logs`, the refs directory holding this ticket's branch and this worktree's gitdir — layered back as writable, so the agent can't touch hooks, config or `origin/main`; prep's host checkout is read-only and `.sandcastle/.env`, `.env` and `.env.local` are covered with `/dev/null`. `default` keeps today's mounts; doctor's "Mounts" section lists each stage's actual mounts and residual risks (⚠ marks a high risk). `network.mode: "internal"` (also via the in-repo provider) puts every stage's container on a per-project Podman `--internal` network with no outbound route, plus one egress proxy container (`sandpipe-egress-<hash>`, run with node from the project's sandbox image, so the image needs node — onboard's template has it) that forwards only HTTPS `CONNECT` to port 443 of allow-listed domains: model APIs (`.anthropic.com`, `claude.ai`, `claude.com`), forges (`.github.com`, `.githubusercontent.com`, `.gitlab.com`), common package registries (npm, yarn, PyPI, Go proxy, crates.io, Maven Central, RubyGems), plus every `ANTHROPIC_BASE_URL` host in `models.json` and every git remote host; the list lives in `src/sandbox/network.ts`. Containers get `HTTPS_PROXY` / `HTTP_PROXY` (both cases) and `NO_PROXY=localhost,127.0.0.1,::1`; direct IPs, IPv6, outside DNS and the host gateway (`host.containers.internal`) have no route, so host services such as a database on the host are unreachable in this mode. The proxy logs each allowed / denied `CONNECT` (`podman logs sandpipe-egress-<hash>` while running) and is removed on exit. `default` keeps today's network; doctor's "Network (all stages)" line shows the scope (⚠ under default) and the allow-list. Under `mode: "enforce"`, an unsupported or unverified field makes `run` refuse to start before any session opens, listing each item with its status and a hint to switch to compat or drop the fields; configs generated by a new `onboard` default to `runPolicy: { mode: "enforce", credentials: { allow: { gate: [] } } }` (`credentials.allow.gate: []`: gate gets no forge token and none of the other keys in `.sandcastle/.env`, install gets no `.env` keys either, and keys your tests need must be added to the list yourself) with no limits prefilled; `doctor` lists the mode and each field's effective value and status, warning under compat and failing under enforce |
| `redactOutput` | `true` | Redacts known secrets before output: the valued entries in `.sandcastle/.env`, the agent's freshly minted token and the notification webhook URL are replaced with `***` everywhere text leaves the pipeline — issue / PR titles and bodies, comments (including the close-parent comment), notification messages (the CLI crash notification included), the one-line error in comments and the terminal, the local error log, the agent session logs (read back and rewritten after each run), the gate logs and the PR's Gate section, and the `usage.jsonl` records. Longer values are replaced first; values under 8 characters are left alone, and encoded leaks are not detected; matching is literal on known values, so values spanning lines, or `"` and `\` once JSON-escaped, don't match. Set `false` to send everything verbatim (the rollback switch) |
| `notify.env` | `SANDPIPE_NOTIFY_WEBHOOK` | Proactive notifications: the name of the `.sandcastle/.env` variable holding the webhook URL (empty in the file falls back to the host's same-named variable; nothing is sent when unset — the URL never goes into the config file, logs or comments, and is blanked in sandbox env so the agent can't read it). One JSON message (`{ text, event, issue, url, reason }`; `text` is one readable line that a Slack incoming webhook accepts as-is; Lark, WeCom and DingTalk bots need their own formats and are not compatible) is POSTed when a ticket is marked stuck (by the host, or by a prep session — noticed by checking the label after it ends), a PR is left for a human, main's fallback full test run fails (main-broken), every profile of a phase hits its usage limit and the run waits (deduplicated with the limit comment: once per wait, not again after a restart), prep hits its usage limit (once per process), or `run` crashes; a failed send (a throw, 5xx or 429) waits 5 s and retries once — a 4xx isn't retried, and the crash notification and `doctor --notify-test` don't retry either — and only warns after that, never blocking the run. The crash notification goes out before the process exits (10-second cap) using only the default variable name `SANDPIPE_NOTIFY_WEBHOOK`: the CLI loads no project config, so projects that customized `notify.env` get no crash notification. `sandpipe doctor` includes it in its checks: with a URL configured it sends one request to see whether the webhook is reachable (an unreachable one only warns), and `sandpipe doctor --notify-test` sends a `test` event message instead (`--fix` doesn't send one) |
| `integrity` | none | Consistency check before merging: `{ name, command(head, baseRef), broken(baseRef) }`. For example, checking whether the database migration chain forked: a rebase can have no text conflict and still break the chain |
| `appendOnlyFiles` | `[]` | Append-only index files. Several tickets appending to one doesn't count as changing the same file, so they can run in parallel |
| `acceptancePrep(branch)` | none | For tickets that change pages, fixed setup steps at the top of the PR's acceptance notes |
| `browser.pagePaths` | `[]` | Regexes for page file paths (relative to the repo root), e.g. `[/^app\/routes\//]`; a ticket touching a matching file counts as changing pages. onboard writes a default for the detected frontend framework (next, remix / react-router, nuxt / vue, svelte, astro; other projects with a web UI get tsx / jsx / vue / svelte / css under `src/`), and leaves it out without a web UI |
| `protectedPaths` | `[]` | Regexes for protected paths (relative to the repo root, no leading `/`, matching `git diff --name-only` output), e.g. `[/^\.github\//, /^migrations\//]`. If a ticket's final diff (after review / revisions / fix) touches a matching file it isn't auto-merged; the PR is left open and the comment lists each "file — rule matched". When the agent resolved conflicts during a rebase, the diff is re-read and checked again before pushing. With rules configured, an unreadable diff also leaves the PR open. A ticket can allow specific files with a `- **Protected**: \`path\`, \`dir/\`` item in its implementation guide (relative to the repo root; a trailing `/` covers everything under that directory, otherwise it must equal the file in the diff): allowed hits don't block the merge but are listed in a `## Protected paths` section of the PR body (in the update comment when the PR already exists; allowed files newly touched while resolving rebase conflicts get a separate comment). A leading `./` or `/` is stripped; when protected paths leave the PR open, the comment lists allowed entries that matched no file. `onboard` writes defaults from what it detects: snapshots (`__snapshots__/` or `.snap`) give `/(^\|\/)__snapshots__\//` and `/\.snap$/`, Playwright snapshot directories give `/-snapshots\//` (written by default for projects with a web UI or a detected Playwright e2e even with no snapshot files yet; see the Browser check section), `.github/workflows/` gives `/^\.github\/workflows\//`, a detected migration directory gives `/^<dir>\//`; nothing detected means no line. `sandpipe doctor` lists the current rules. Lockfiles are not a default (every ticket that adds a dependency changes them); add them yourself if needed (see `docs/adr/0003-protected-paths.md`) |
| `trustedAuthors` | `[]` | Extra logins whose tickets count as trusted, e.g. bot accounts not installed as a GitHub App. A ticket's author is trusted when it's a bot, is in this list, or has admin / write permission on the repo (maintain counts as write) — the agent identity (`agentLogin`) is the exception: never trusted, even as a bot. Tickets from untrusted authors without `sandcastle:trusted` aren't prepped or started: they get `needs-triage` and one comment. Comment markers (review passed, reprep, limit wait) honour only the host identity (the login running the pipeline); agent decisions additionally the `agentLogin`; a PR's `/sandcastle` or Request changes counts only from trusted authors (the agent identity doesn't). Agents in the sandbox only read comments whose `author_association` is OWNER / MEMBER / COLLABORATOR or from bots; this list doesn't apply there |
| `beforeSchedule()` | none | Maintenance run on the host at the start of every scheduling pass |
| `texts` | generic | Bodies of auto-opened tickets and inline prompts |

## Running as a service

To run the pipeline unattended (overnight, over the weekend), put `sandpipe run` under a process supervisor on the machine that hosts the worktrees: systemd on Linux, launchd on macOS. One instance per project — the run lock makes a second copy on the same project exit with an error right away. Set `maxIdlePolls: Infinity` (see Optional) so the run never exits on its own: with the default, once enough idle polls pass it exits with code 0, `Restart=on-failure` won't bring it back, and launchd's `KeepAlive` would restart it after every idle exit.

- **Paths and environment**: `WorkingDirectory` is the project root. A user unit / launchd agent doesn't inherit your shell's environment: set `HOME` (gh's and Claude's config live there) and a `PATH` that reaches `node`, `git`, `gh` and `podman`. Run a released package — a global install (`sandpipe run`), or a pinned `npx sandpipe@<version> run` / `pnpm dlx sandpipe@<version> run`.
- **Restart policy**: systemd uses `Restart=on-failure` with `RestartSec` (the pause between restarts keeps a broken environment from spinning); `KillMode=mixed` lets a stop's SIGTERM reach the main process while leftover children are reaped. Failed starts count against systemd's start limit — raise `StartLimitBurst` for a long-lived service. launchd uses `KeepAlive`.
- **Stopping**: `systemctl stop` (or `launchctl unload`) sends SIGTERM, which winds down like Ctrl-C — in-progress sessions are listed, the run lock is released, exit code 143 — and the supervisor doesn't restart a stop it initiated itself, so it stays down. systemd treats exit code 143 as a failure unless told otherwise (the unit would show `failed` after a stop), so the example sets `SuccessExitStatus=143`. After a `kill -9`, the leftover `run.lock` is taken over by the next start: the lock holds a lease (pid, host, process start time), and takeover requires the recorded pid to be dead — or alive but reused by another process; a live lease on another machine is never taken over, and the startup error names the holder's pid and host.
- **Logs**: terminal output goes to journald (`journalctl --user -u sandpipe.service`) or to launchd's `StandardOutPath` / `StandardErrorPath` files, which launchd doesn't rotate — set up newsyslog for a long run. Files under `.sandcastle/logs/` are pruned by the pipeline itself: a `.log` file last touched 14 days ago is deleted, and `errors.log` rotates to `errors.log.1` at 10 MB; `usage.jsonl` and the other data files are kept. Failures also append one JSON line each to `events.jsonl` — every failure exit records one (gate, build and landing failures, prep session failures, rebase / merge failures, dead credentials, protected-path and browser-check blocks, usage limits, resource limits, each transient retry with its ordinal (including the whole-pass rerun when a scheduling pass hits a transient forge error, with one more line once the attempts run out), and cancellation by Ctrl-C / SIGTERM or `sandpipe cancel`), with a class, reason, redacted evidence and the notification it goes with — kept like the other data files. To stop a running delivery, `sandpipe cancel <delivery id>` writes one cancel-request file under `.sandcastle/logs/requests/`, which the control process consumes within seconds (and deletes): the attempt is aborted, the local delivery state records the cancellation, all evidence is kept, and scheduling no longer reruns that ticket on its own. `sandpipe report [<issue>]` renders these same local files into a static HTML report under `.sandcastle/logs/reports/` (`<issue>.html`, or `all.html` without an issue) — deliveries and attempts with their phases and results, failure events, screenshots and log links — writing nothing but that one file. Before writing, the report also runs a credential scan: the embedded text is redacted against the known values (`.sandcastle/.env`, the Claude credential keys, `SANDPIPE_NOTIFY_WEBHOOK`), then the HTML — raw and escaped forms alike — and the linked text files (`.log`, `.md`, `.json`, `.jsonl`, `.txt`) are scanned for the raw values; any hit refuses to write the report, printing each `file:line:col` with the key name only (never the value) and exiting 1, while a clean scan writes the file and appends a credential-scan section to it (key names, files scanned, the conclusion, and the fixed notes that screenshots get no OCR and the agentApp's freshly minted tokens are unavailable offline). Values under 8 characters are skipped; a project with a custom `notify.env` key is a known gap, as the report reads no project config.
- **Credentials and variables**: Claude credentials stay in `.sandcastle/.env` — write no secrets into the unit / plist. Optional environment variables: `SANDPIPE_LANG` (`zh` / `en`, terminal only), `SANDPIPE_NOTIFY_WEBHOOK` (the crash notification reads it from the host environment when `.sandcastle/.env` has no value), `SANDCASTLE_ONLY` (comma-separated issue numbers; usually unset under a daemon).

Example (systemd user unit, `~/.config/systemd/user/sandpipe.service`; start it with `systemctl --user enable --now sandpipe` — a user unit stops at logout unless `loginctl enable-linger` is on):

```ini
[Unit]
Description=sandpipe run (my project)
# Failed restarts count against systemd's start limit; leave headroom for a long-lived service
StartLimitBurst=10

[Service]
WorkingDirectory=/path/to/project
# A user unit doesn't inherit your shell's PATH — spell out where node, git, gh and podman live
Environment=PATH=/home/you/.local/share/pnpm:/usr/local/bin:/usr/bin:/bin
Environment=HOME=/home/you
ExecStart=/home/you/.local/share/pnpm/sandpipe run
Restart=on-failure
RestartSec=30
# The stop's SIGTERM reaches the main process, which winds down (exit 143); leftover children are reaped
KillMode=mixed
# Exit 143 after SIGTERM is a clean stop, not a failure
SuccessExitStatus=143

[Install]
WantedBy=default.target
```

Example (launchd agent, `~/Library/LaunchAgents/com.example.sandpipe.plist`; on macOS podman runs in a VM that doesn't start on its own at boot — run `podman machine start` first, or give the machine its own agent):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.example.sandpipe</string>
  <key>WorkingDirectory</key>
  <string>/path/to/project</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/sandpipe</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/Users/you</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/you/Library/Logs/sandpipe.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/Library/Logs/sandpipe.log</string>
</dict>
</plist>
```

## Models

Which profile each phase uses lives in `.sandcastle/models.json` (an ordered profile list per phase with fallback on usage limits, and each profile's model, effort and env; `sandpipe doctor` shows the current picks). Whatever the profile, every `claude` invocation in the sandbox is launched with Claude Code's built-in commit / PR attribution turned off: `--settings '{"includeCoAuthoredBy":false,"attribution":{"commit":"","pr":""}}'`, which outranks the project's own `.claude/settings.json`, so it can't be turned back on there. Commits and PRs therefore carry no model-name `Co-Authored-By` trailer; without this, a third-party profile — one routing `opus` through `ANTHROPIC_BASE_URL` to another vendor — would still be attributed to an Anthropic model, because Claude Code only sees the alias. Which profile / model each phase actually used is recorded in the PR body's Usage table.

## Labels

| Default name | Meaning |
|---|---|
| `Sandcastle` | Picked by a human; the pipeline only handles tickets with this label |
| `sandcastle:prepped` | prep confirmed the ticket can be implemented |
| `sandcastle:pr-open` | PR opened, waiting for human review |
| `sandcastle:reviewed` | Review passed; the gate is running. If the run is interrupted and the branch is unchanged, the next run goes straight to the gate instead of reimplementing and re-reviewing. Created by the pipeline on first use |
| `sandcastle:merging` | PR opened and the gate passed; waiting for checks / merging. If the run is interrupted, the next run resumes waiting instead of reimplementing. Created by the pipeline on first use |
| `sandcastle:stuck` | Needs a human; the reason is in an issue comment |
| `sandcastle:decided` | The agent made a design decision on a human's behalf; remove it after you've reviewed it |
| `flaky` | Tests that only passed on a rerun in the gate; the pipeline opens these tickets automatically |
| `sandcastle:main-broken` | The fallback full run on main failed; the pipeline opens this ticket automatically and puts it first; while one is open, other tickets are left as PRs until it's fixed (ADR 0007) |
| `sandcastle:waiting-main` | Tickets held as PRs by a main-broken ticket; once main is fixed they are auto-rebased and re-gated before merging (ADR 0007). Created by the pipeline on first use |
| `ready-for-agent` / `ready-for-human` | Triage after splitting tickets |
| `needs-triage` | The ticket's author lacks write access; waiting for a maintainer to confirm it (`labels.needsTriage`). Created by the pipeline on first use |
| `sandcastle:trusted` | A maintainer confirmed this ticket can go to Sandcastle (`labels.trusted`; adding a label needs at least triage access). Tickets with a trusted author ignore this label and pass outright; only for untrusted authors must it be applied by the host identity (the login running the pipeline) or someone with admin / write: the pipeline reads the last labeller from the issue timeline — the agent's doesn't count, and a label with no labelling event is treated as invalid. Created by the pipeline on first use |

`sandpipe doctor --fix` creates any missing labels and builds the missing image from the Containerfile.

The image records the sha256 (hex) of the Containerfile's bytes in its `sandpipe.containerfile` label when built. When that label no longer matches the current Containerfile — including images built before the label existed — the image is stale: `sandpipe doctor` reports ⚠ "The Containerfile changed; the image is stale", and `sandpipe doctor --fix` rebuilds it from the current Containerfile. `sandpipe run` also prints a ⚠ warning once at startup in that case but keeps running (an absent image is reported elsewhere, not there).
