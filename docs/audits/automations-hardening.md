# Automations hardening audit

Date: 2026-12-19

Scope: `jobs/router.mjs`, `jobs/state.mjs`, `jobs/github.mjs`,
`jobs/scheduled-job.mjs`, and `jobs/complexity.mjs` on `main` (`5f46b2f`).
Workflows, input data and contract behavior were not changed.

## Findings

### AH-01 Router silently accepted bad events
`jobs/router.mjs` treated every read or JSON error as `{}`. A missing, empty,
corrupt, wrong-type or very large event file passed as a normal run. Event and
action names were inserted into logs and the step summary without validation or
line control. The script did not reject extra arguments. Unexpected summary
write errors could escape as a stack trace. The `manual` default had no handler.

Fix: validate arguments, event name, action and root object. Cap event data at
1 MiB, reject missing/empty/corrupt/wrong-type data with one `Error:` line and
a nonzero exit, add a `manual` handler, redact token-like values, keep log and
summary lines one-line, and wrap summary write faults.

### AH-02 State merge trusted issue data
`jobs/state.mjs` accepted wrong-type `known` or `failures`, duplicate URLs and
unsafe URLs. Output key order followed input order. Object keys such as
`__proto__` were unsafe.

Fix: validate the known map, URL shape (GitHub HTTPS URL), entry types, repo
names, names and timestamps. Refuse duplicates. Return sorted next keys and
sorted fresh failures, so output and state serialization are deterministic.

### AH-03 GitHub client had no time, size or shape limits
`jobs/github.mjs` had no fetch timeout and no response size cap. Invalid JSON
errors could include response text. Rate-limit reset headers could throw a
`RangeError`. API response types were trusted, so malformed data caused
`TypeError` or silent wrong counts. `readKnown` read only the first issue page
and silently reset corrupt state to `{}`. An existing closed state issue could
not be reopened on a real new failure. State JSON could break its own code
fence through backticks. One `REPOS` lookup failure aborted the whole list.

Fix: add a 30-second timeout and 4 MiB response cap, normalize network, timeout,
non-200 and rate-limit errors, validate rate-limit headers and response shapes,
validate run URLs, cap retries/pages at 10, and paginate `readKnown`.
Corrupt/oversized/wrong-type state now fails plainly. Backticks in state JSON
are escaped as `\u0060` so the fenced block stays intact. `saveKnown` accepts a
`reopen` option and sets `state: "open"` only when the caller has a real new
reason. A failed `REPOS` lookup becomes an error row instead of hiding the
other repositories.

### AH-04 Scheduled job hid failures and ignored bad arguments
`scan` aborted on the first bad repository. State read/save errors printed an
annotation but left the run green. `readKnown` corruption silently emptied the
alarm memory. A closed state issue was never reopened on a new failure. Extra
arguments and flags were ignored. Digest reports were written directly, so a
failed write could damage old output. Report cells were not escaped.

Fix: validate arguments and task names; catch per-repository failures, keep all
rows visible and stop only after a rate limit; make corrupt state, read faults
and write faults produce one `Error:` line and nonzero exit after the report is
written; skip saving state when the scan is incomplete; reopen a closed state
issue only when a new failure appears; write `reports/digest.md` with
temp-and-replace; escape report cells and redact tokens.

### AH-05 Complexity job trusted paths, issue pages and direct writes
`jobs/complexity.mjs` ignored arguments, had no timeout/response cap and let
invalid JSON/shape errors leak internal messages. A bad rate-limit reset header
could throw `RangeError`. `trigger` looked only at the first 100 open issues, so
it could open a duplicate when the existing issue was on a later page. It
created a new issue instead of reopening a closed one, and had no guard for a
trigger called with no limit crossed. File paths from the API were inserted raw
into issue markdown and report tables. Reports were written directly. Corrupt
API responses were reported as a warning on a green run.

Fix: reject unexpected arguments; add timeout, 4 MiB response cap, normalized
API errors, response-shape validation and rate-limit safety; validate file
entries and limits; escape paths, cells, links, warnings and trigger lines;
paginate open and closed issue searches with a page cap; update the open issue,
reopen a closed issue only when a limit is crossed, and never POST when one
already exists; write both reports with temp-and-replace; keep the old report
on write failure; redact token-like values. Corrupt GitHub API data now fails
the run nonzero after the report and warnings are written. Per-repository HTTP,
timeout and rate-limit read failures and trigger failures stay warnings on a
green run, as the README promises, and are never silent.

### AH-06 No regression suite for the Node jobs
There was no `package.json` test script or Node test tree. The repository's
pre-push audit found no test suite.

Fix: add a `node --test` suite under `tests/` using `node:test` and a mock
fetch. No test makes a real network call. Tests cover event/state/API
corruption, limits, timeouts, rate limits, pagination caps, argument refusal,
per-repository isolation, duplicate issue prevention, closed issue reopen
rules, escaping, token redaction, deterministic output and atomic report
replacement.

## Decisions

- Standard error shape: one `Error: <plain text>` line on stderr and exit code
  1. No stack trace. No local file paths in error text.
- Caps: 1 MiB for event and state JSON, 4 MiB for API responses, 30 seconds for
  an API request, 10 pages per list.
- `state/health.json` and `state/heal.json` are owned by the self-check scripts
  and were not touched.
- Complexity read/trigger failures stay warnings on a green run (existing
  README contract). Malformed API data is a hard failure with a nonzero exit so
  a broken parser cannot pass silently.
- A closed complexity issue is reopened only when a limit is crossed again. A
  closed "Known broken runs" issue is reopened only when a new failure appears.

## Verification

- Before fixes: `npm test` ran 39 tests with 3 pass and 36 fail.
- After fixes: `npm test` ran 39 tests with 39 pass and 0 fail.
- `node --check` passed for every changed `.mjs` file.
- `python3 .github/self-check/check_template.py` passed.
- `bash hooks/pre-push-audit.sh --check` passed after the changes were
  committed.
