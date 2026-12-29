# automations

Internal scheduling and event automations on GitHub Actions.

## Scheduled work

| Workflow | When (UTC) | What it does |
| --- | --- | --- |
| `schedule` | Every hour at :07 | Reads every repository. Turns the run red when a run failed that was not reported before. |
| `schedule` | Every day at 07:20 | Writes a report of the last 24 hours: commits, issues, pull requests, broken runs. |
| `complexity` | Every Monday at 06:40 | Measures each repository. Opens one issue where a repository grew past a limit. |
| `carrier sync drift` | Every Monday at 05:12 | Checks the shared file copies of all 18 contract repositories. Writes one report table and updates one issue titled `Carrier sync drift report`. |
| `self-check` | Every 15 minutes | Re-runs, switches on or dispatches this repository's own scheduled workflows. |

Run one by hand: Actions → pick the workflow → Run workflow.

## Complexity check

The weekly `complexity` workflow reads the file list of each repository. It
counts files, total size, the largest file and the number of workflows. A
binary asset, a lockfile, a build output and a generated folder are not counted.

A repository is over a limit when it has more than one of these:

| Measure | Limit |
| --- | --- |
| Files | 400 |
| Size | 3,000 KB |
| Largest file | 250 KB |
| Workflows | 12 |

For a repository over a limit, the workflow opens one issue, `Compression
needed: <owner>/<repo>`. The issue shows the numbers, the largest files and the
steps. Compression means making the repository smaller: move a copied check to
`KingVacua/pre-push-audit`, split the largest file, delete a generated file, or
merge two workflows. On the next weekly run the check edits the same issue. It
reopens the old issue only when it is closed and a limit is crossed again.

The run stays green. The issue is the trigger, and a warning on the run page
says how many repositories are over a limit. A trigger that failed, or that was
skipped, adds a warning with the repository name and the reason, so a bad
`GH_TOKEN` does not stay hidden in the report. A repository that could not be
read adds a warning with its name and the reason.

Opening issues needs the `GH_TOKEN` secret. Without the secret the check
measures the public repositories of the account, opens no issue, and puts a
warning with the reason on the run page.

## Carrier sync drift report

The weekly `carrier sync drift` workflow runs every Monday at 05:12 UTC and by
hand. It checks out `KingVacua/pre-push-audit` at a pinned commit, clones the
18 contract repositories read-only, and runs the carrier sync guard from
`KingVacua/pre-push-audit` with `--drift-report --dry-run` to compare every
shared file copy with the canonical copy.

It writes one report table to the run summary with these columns:

| Repo | Shared file state | First problem |
| --- | --- | --- |

The state is `in sync`, `behind`, `missing file` or `unreadable`. The workflow
then opens or updates exactly one issue titled `Carrier sync drift report`. It
never opens a second issue and never comments on any issue.

A repository it cannot read is listed in the report as `unreadable` with the
reason, and the run still ends green. The workflow has `contents: read` and
gives the job only `issues: write` in this repository, for the one report
issue: it changes no file and writes nothing in any other repository. The
issue is written with the `GH_TOKEN` secret when it is set, and with the
built-in `GITHUB_TOKEN` otherwise. If the issue write fails, the report still
shows in the run summary and a warning gives the reason.

## Status snapshots

`main` is protected. The self-check workflow writes its status snapshots to the
unprotected `status` branch, never to `main`:

- [status/health.json](https://raw.githubusercontent.com/KingVacua/automations/status/status/health.json)
- [status/heal.json](https://raw.githubusercontent.com/KingVacua/automations/status/status/heal.json)

See also [status/README.md](status/README.md).
