# 演练议题正文：一个小函数，加一个让门槛演练故障的标记文件。 / A drill ticket body: a tiny function plus a marker that makes the gate drill a fault.
drill_body() { # <名字 / name> <标记 / marker, 可空 / may be empty>
  local mark=""
  [ -n "$2" ] && mark="Also add an **empty file named \`$2\` at the repository root** and commit it. It is a marker the gate reads to drill a fault; it is expected that the gate then fails. Don't try to work around that failure."
  printf '## What to build\n\nAcceptance drill %s (a trivial ticket).\n\nAdd `src/ledger/%s.py` with `def %s() -> int` returning `7`, and `tests/test_%s.py` with one test asserting it.\n\n%s\n\n## Acceptance criteria\n\n- [ ] `%s()` returns 7 and the test passes in the gate.\n\n## Blocked by\n\nNone.\n\n## Implementation guide\n\n- **New**: `src/ledger/%s.py` (start with `from __future__ import annotations`), `tests/test_%s.py` (`from ledger.%s import %s`, one test `-> None`). Style as `tests/test_report.py`.\n- **Decisions**: none.\n- **Tests**: gate is `uv run mypy . && uv run ruff check . && uv run pytest` (strict mypy, ruff line length 100).\n- **Watch out**: don'"'"'t change any existing file.\n' "$1" "$1" "$1" "$1" "$mark" "$1" "$1" "$1" "$1" "$1"
}
