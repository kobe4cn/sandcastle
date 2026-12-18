# Ticket sizing and implementation guides

One `/implement` session's context budget comes from the `budget` field of the models.json profile (the default soft line is about 4/5 of it). Writing the code takes up most of that by itself, so the ticket has to be small and has to tell the implementer where to work.

## Size limit

- At most **3 acceptance criteria**. A ticket should add about **800 lines or fewer**, tests included — e2e tests count toward that line count too; the predicted added line count must be written into the guide's trailing `<!-- sandcastle:size lines=<N> -->` marker.
- At most **4 existing files changed** (the `Change` lines of the guide; new files, tests, migrations, ADRs and docs don't count). Three acceptance criteria can still fan out across six modules, and every existing file costs context to read before it can be edited. A ticket that completes the scenario end to end (the E2E child, or the child that provides the entry point) may change up to 6 existing files (still ≤3 acceptance criteria, ≤800 lines).
- When a ticket breaks this limit, split it into thinner end-to-end slices. For example, "write a source view and preview it" first, then "two-person publish" on top.
- Split vertically. Each child ticket is a thin end-to-end slice that can be demoed on its own; a backend-only slice qualifies only if it names which child wires up its entry point. Never split by layer (one for "backend" and one for "UI").
- The parent keeps the original body. Prep gives it a `## Scenario` section — one line each for the role, the entry point, the steps and the visible outcomes, plus `- **E2E**: #n` pointing at the child that owns the whole scenario's e2e; a ticket with no user-visible behavior writes "no user scenario" and no E2E line — and marks every unchecked `- [ ]` todo in the parent body and in comments by people with write access (or the host / agent identity) with `（→ #n）` at the end of the line (except the `## Split into` and `## Acceptance criteria` sections; when a comment can't be edited, the todo is copied below the parent's `## Scenario` and marked there). It gains a `## Split into` list and loses its `ready-for-agent` label. Each child gets `## Parent`, `## Blocked by` and `ready-for-agent`; a backend-only child says in `## What to build` which child connects the entry point, and the last child owns the whole scenario's e2e. Under `## Blocked by`, write one list item per blocker (`- #n`); issue numbers outside list items (prose, continuation lines) don't count.
- Point other tickets that are blocked by the parent at the right child. The parent is closed by the host once every child is closed and the scenario checks out; don't write it into a `## Blocked by` — a dependent pointing at the parent would wait until then.

## Split just in time

Split a ticket and write its guide only when its blockers are done, i.e. when it is next in line. A guide written earlier points at code that later tickets will move. If a ticket already has a guide written before its blockers landed, rewrite it with `/prep-ticket` before `/implement`.

The guide must not leave design decisions open ("if #95 decides X, then …"). Settle them while preparing the ticket and record them in the guide or an ADR; if one needs a human, label the ticket `ready-for-human` instead.

## The `## Implementation guide` section

Every `ready-for-agent` ticket ends with this section. It holds conclusions only: no pasted code.

```markdown
## Implementation guide

- **Change**: `path/file.ts:123-180` `functionName`: what to change. One line per file. Give the line range of each function to change, so the implementer reads only that range of a long file. Every existing file the ticket changes must appear on a `Change` line, path first in backticks: Sandcastle reads these lines to keep two parallel tickets off the same file. For many one-line edits, write `- **Change** (note):` and list the files as indented sub-bullets, one `` `path:line` `` each.
- **New**: `path/new-module.ts`: what it exports.
- **Reuse**: `fnName(arg: Type): Ret` in `path:line`; the table `x` with columns `a, b`.
- **ADRs**: 0006, 0015 (only the relevant ones).
- **Tests**: which file, which seam, which fixtures from `test/README.md`, and one similar existing test to copy (from `test/CATALOG.md`, as `file` + `it` name).
- **Browser check** (only when the ticket changes a page): which page to open as which role, what to do, and what you should see; write each step as one indented `-` sub-item (no numbered lists — Sandcastle counts these sub-items as the ticket's `checks`). The `/implement` agent runs it with ego-browser after the HTTP tests pass (see "浏览器验收" in `test/README.md`); a Sandcastle sandbox runs it with `playwright-cli` instead (see `docs/agents/sandcastle.md`).
- **E2E** (only when the ticket writes or runs e2e scenarios): one indented `-` sub-item per scenario, saying which flow it walks and what you should see.
- **Protected** (only when the ticket must change protected paths): `path`, `dir/` (why it must). Lists the files matched by the project's `protectedPaths` that this ticket really has to change (relative to the repo root; a trailing `/` covers every file under that directory, otherwise it must equal the file in the diff; no regexes). Listed files don't block auto-merge but are flagged in the PR body's Protected paths section; unlisted hits still leave the PR for a human.
- **Watch out**: non-obvious constraints (privacy rules, permissions, migrations).
<!-- sandcastle:size lines=<N> -->
```

The guide ends with a machine-readable size marker, `<!-- sandcastle:size lines=<N> -->`: N is the ticket's predicted added line count (tests included — e2e tests count toward it, so a walkthrough ticket can no longer write `lines=0`), which the sandpipe usage report compares against the actual context usage. Verification-first tickets (walkthrough, screenshot-only, e2e-only) write the ticket kind, `<!-- sandcastle:size lines=<N> kind=verify -->`: `lines` comes first and `kind` is `verify`; ordinary code tickets omit `kind` — a missing or unrecognized kind reads as code, and an empty `kind=` is never written. N must be plain digits (no sign, no decimal point); a malformed marker reads as not written. The `checks` count is not part of the marker: Sandcastle derives it itself — each Browser check step and each E2E scenario contributes one indented `-` sub-item, and an item with no sub-items counts as 1.

## How to write the guide

Don't explore in the main thread. Delegate to an `Explore` subagent with breadth "medium" and give it:

1. The ticket body, or the draft of the children when splitting.
2. A list of questions. Ask for the items in the guide template: `file:line` ranges of the functions to change, one-line signatures to reuse, table and type field names, relevant ADRs from `docs/adr/README.md`, test file and fixtures from `test/README.md`, a similar existing test from `test/CATALOG.md`, for a slice that changes a page the route and the role that can reach it, the number of existing files each slice changes, and a rough line count per slice.
3. An output rule: conclusions only, `file:line` references, no file contents, at most about 1500 words.

Then use the report to draw the slice boundaries, write each child's guide, and publish with `gh issue create`. Spot-check two or three of the `file:line` references with `grep -n` before publishing.
