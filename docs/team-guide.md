# Team guide

[中文](team-guide.zh-CN.md) | English

Two questions every team asks: **which tickets does Sandcastle take**, and **where do those changes merge — and who merges them into `main`**. This guide answers both by task. It describes current behaviour only and adds nothing new; the field-by-field reference stays in [docs/config.md](config.md) — the [Target branch](config.md#target-branch) section, the [`scope`](config.md#optional) and [`protectedPaths`](config.md#optional) rows of the Optional table, and the [labels](config.md#labels) table.

## Part 1. Which tickets Sandcastle works on

### Entering the pipeline

One label starts everything: a human adds `Sandcastle`, and scheduling looks at that label alone — `ready-for-agent` is not an entry condition. From there the pipeline runs its usual steps: prep reads the ticket and, when it is too big for one implement session, splits it into child tickets, each with an implementation guide; scheduling picks tickets whose dependencies have landed; then implement, review, the gate, and the merge. Two triage labels come out of prep: `ready-for-agent` marks a ticket as ready to be scheduled, `ready-for-human` marks it as needing a person (a decision, missing information).

### Trust: whose tickets may start

A ticket's author is trusted when it is a bot, is listed in `trustedAuthors`, or has admin / write permission on the repository. The workflow bot `github-actions` is untrusted by default — any workflow can forward external content under its identity; add it to `trustedAuthors` if your repo relies on workflow-opened tickets. Anything else needs a maintainer's confirmation:

- an untrusted author's ticket without `sandcastle:trusted` is never prepped or started — it gets `needs-triage` and one comment;
- `sandcastle:trusted` counts only when applied by the host identity (the login running the pipeline) or someone with admin / write access — the agent's label doesn't count.

### Dependencies must land on the ticket's branch

A `## Blocked by` blocker counts as landed once it is closed. A ticket targeting an integration branch is stricter (#601): the blocker's merge commit must be an ancestor of that branch or of `baseBranch` — merged into a *different* integration branch, its changes aren't visible on this ticket's branch. Such a ticket gets `sandcastle:stuck` with a comment naming where the dependency merged and what this ticket targets; run `sandpipe promote <branch>` to bring it over, then remove the stuck label to resume scheduling.

### Only some tickets: `SANDCASTLE_ONLY`

```sh
SANDCASTLE_ONLY=12,15 sandpipe    # only #12 and #15
```

Comma-separated issue numbers; a leading `#` is allowed. The run ends once every named ticket is in a human's hands (awaiting merge, stuck, or closed). Tickets split off a named one count as named automatically — prep writes them into the parent's `## Split into` list, and that list (grandchildren included) widens the selection, without bypassing the trust check or this scope; once a named ticket has split, the exit decision follows those children instead of the still-open parent. A ticket whose own body's `## Parent` names a listed parent counts as named too (one level only, no recursion), still behind the trust check; a `## Parent` holding two different numbers, or a number that isn't a safe positive integer, doesn't count.

The variable is only the starting value: every scheduling pass re-reads `.sandcastle/only.txt` in the config directory (#874), so changing the scope needs no restart — the next pass picks it up. The file lists the same numbers, comma or newline separated, with lines starting `#` as comments. While the file exists it replaces the variable wholesale (no union: a ticket removed from the file stops being picked up even if the variable still names it); an empty file (comments and blank lines included) means no limit, like an unset variable. When the names don't parse, a limited previous scope is kept and an unlimited one pauses new pickups (running tickets carry on, not counted as idle, resuming the pass after the file is fixed), with a warning either way — a broken list never opens the scope up. The variable has no comment rule: `SANDCASTLE_ONLY=#12` still means only #12. The file isn't committed (onboard/update put `only.txt` into `.sandcastle/.gitignore`) — it's a per-machine setting, like `.env`.

### Dispatch in one sentence: the console's overview page

The console's overview page has a "Dispatch in one sentence" card (#1327): write one sentence about what should be done, hit "Preview" to see the title, body and labels the ticket would carry, and hit "Confirm dispatch" to actually create it; cancelling or closing the dialog creates nothing. The ticket is filed under the console host's forge identity and its body always ends with a fixed note (written in Chinese) saying it was filed from the console and that prep will fill in the acceptance criteria; from there it walks the usual prep → implement → verify → review → gate → land pipeline. The named scope still governs it: when `only.txt` names tickets the new number is appended (picked up the next pass), when the scope is unlimited the file stays unwritten, and when the scope comes from the environment variable the request is refused before anything is created — dispatch never quietly replaces the variable's scope with a file.

Safety boundaries (#1326): on a loopback-only listen (127.0.0.1 / localhost) dispatch is enabled by default — the endpoint carries three gates (an HttpOnly cookie, same-origin Origin checking, a one-time nonce), so CSRF and other pages on the machine can't reach it; on a remote listen it is off by default and opens only with an explicit `console.dispatchOnRemote: true` in the project config. Every confirmation (refused ones included) leaves one audit line in `.sandcastle/logs/console-actions.jsonl` (the original sentence among it). The ticket enjoys no allow exemptions: `allow-protected` still needs a human confirming in their own console, and the `human-merge` gate carries on as ever — it is an ordinary ticket; only the filing act changed, from filling a web form to one sentence.

### One person's share: `scope`

The scope says which of the labelled tickets *this* control process may touch. Two places to set it, the command line winning (the `scope` row of the [Optional table](config.md#optional)):

```sh
# .sandcastle/.env — per person, uncommitted
SANDCASTLE_SCOPE=assignee:@me
# or per run; the command line wins over the .env
sandpipe run --scope assignee:@me,label:ui
```

- `label:<name>` — only tickets carrying that label;
- `assignee:<login>`, or `assignee:@me` (this machine's `gh` / `glab` login, the recommended form) — tickets assigned to that login and unassigned ones (first claim wins; tickets assigned to someone else are left alone);
- several entries comma-separated mean AND (`assignee:@me,label:ui`); at most one `assignee:` entry;
- out-of-scope tickets get no prep, no comments, no label changes;
- `sandcastle:main-broken` and `flaky` tickets are repo-wide — every scope handles them;
- for a team, write `scope: { required: true }` in the config: a run without a scope refuses to start, so a missing local setup can't sweep the whole repository's tickets.

### Keeping a ticket away

Remove the `Sandcastle` label — the pipeline only handles labelled tickets — or add `sandcastle:stuck`: the ticket then needs a human (the reason is in a comment), is never scheduled, and removing the label resumes it.

## Part 2. Where changes merge, and who merges into `main`

Three patterns, from one person to a team. A ticket's target branch resolves as `branch:<name>` label, then the `branches` rules, then `baseBranch`; the full order and every field are in the [Target branch](config.md#target-branch) section.

### Pattern 1: one person, straight into `main`

```ts
export default defineProject({
  // ... install, isolation, gate unchanged ...
  autoMerge: true, // the default; onboard writes false first — see onboarding-checklist.md
});
```

Label a ticket `Sandcastle`; it becomes a PR onto `baseBranch`; once the review, the gate and the PR checks pass, Sandcastle merges (rebase by default) and the platform closes the ticket through the PR. With `autoMerge: false` every passing PR is left for a human to merge instead.

Protected paths are the one brake here: a final diff touching a `protectedPaths` rule (`.github/workflows/`, migrations, snapshots...) is never auto-merged. The ticket's implementation guide must list the files under `- **Protected**:`, and someone with write access — the host identity or an admin / writer, never the agent — must add `sandcastle:allow-protected`; then the merge goes through (the [`protectedPaths`](config.md#optional) row).

### Pattern 2: an integration branch per person

```ts
export default defineProject({
  // ...
  branches: [
    { assignee: "alice", branch: "feat/alice" },
    { label: "ui", branch: "feat/ui" },
  ],
});
```

Or per ticket, a `branch:<name>` label — it wins over the rules, and several `branch:` labels on one ticket are a hard error. The rules match in array order and the first wins; `assignee` and `label` written together mean both (AND); a rule's `branch` must not equal `baseBranch`.

The work branch is cut from the integration branch and the PR is opened with it as the base; after review and the gate Sandcastle auto-merges into the integration branch and closes the ticket itself, with a comment "merged into `<branch>` (PR #n); run `sandpipe promote <branch>` to go live" (the platform doesn't close a ticket through a PR whose base isn't the default branch). An integration branch is **never** auto-merged into `baseBranch`.

### Pattern 3: a team, scopes plus integration branches

```ts
export default defineProject({
  // ...
  scope: { required: true },
  branches: [
    { assignee: "alice", branch: "feat/alice" },
    { assignee: "bob", branch: "feat/bob" },
    { label: "ui", branch: "feat/ui" },
  ],
});
```

Each person runs the pipeline on their own machine with `SANDCASTLE_SCOPE=assignee:@me` and lands on their own integration branch; a feature spanning several people gets a `label`-matched branch of its own. The run lock is per machine, so the machines don't block each other — it's the scopes that keep the control processes off each other's tickets, and unassigned tickets go to whoever claims them first.

### Going live: `sandpipe promote <branch>`

Run it in the project root. It opens **one PR from the integration branch to `baseBranch`**: the body lists the tickets merged into the branch (number, title, each one's PR) and the commits ahead of `baseBranch`. It is opened only, never merged, and never given any go-ahead label — a human with write access reviews and merges by hand. An existing open PR on the same branch only gets its body updated; a missing branch, no commits past `baseBranch`, or the branch being `baseBranch` itself errors out.

### Around the integration branch

- **Auto-sync with `main`** — `syncBranches`, default `true`: every scheduling pass merges `baseBranch` into each integration branch with tickets in flight, with a merge commit (never a rebase — landed tickets must not be rewritten). While a `sandcastle:main-broken` ticket is open on `baseBranch`, syncing is skipped. `syncBranches: false` leaves the merging to a human.
- **`sandcastle:sync-conflict`** — a conflict during the sync opens a ticket (carrying `ready-for-human`, without `Sandcastle`, so it never enters the pipeline) naming the branch and the conflicting files. A maintainer merges `baseBranch` in, resolves the conflicts, pushes, and closes the ticket; if the conflict remains, it is reopened next pass.
- **The branch's fallback run failed** — the full test run on an integration branch opens a `sandcastle:main-broken` ticket carrying `branch:<branch>`, `Sandcastle` and `ready-for-agent`: the agent fixes it like any other ticket. While it is open, other tickets onto that branch are held as PRs.
- **A dependency merged into another branch** — see Part 1: the ticket sits on `sandcastle:stuck` until the dependency reaches its target branch or `baseBranch` (for example via `sandpipe promote`); remove the label afterwards.

## Who does what

| Stage | Sandcastle, automatically | A maintainer, by hand |
|---|---|---|
| Choosing tickets | — | label tickets `Sandcastle`; `sandcastle:trusted` for untrusted authors |
| Implementing | prep and split, schedule by dependencies, implement, review, gate | answer `sandcastle:stuck` tickets — the reason is in each ticket's comments |
| Merging | merge into the ticket's target branch; never `baseBranch` from an integration branch | `sandcastle:allow-protected` when the ticket declares protected paths |
| Going live | auto-sync integration branches with `baseBranch`; close integration-branch tickets with a promote hint | review and merge the promote PR by hand; resolve `sandcastle:sync-conflict` |
| When main breaks | open `sandcastle:main-broken` / `flaky` tickets and put main-broken first — the agent fixes it | — |
