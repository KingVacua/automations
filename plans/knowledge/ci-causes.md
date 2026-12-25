# CI causes

One entry per live break. Each entry names the cause, the evidence, and the rule that stops it coming back.

## 2026-12-14 - probe workflow (run 49250318340, commit 4b9e1ca) - fixed by removal

Cause: `probe.yml` was a hand-started diagnostic workflow on the default branch. It had only a `workflow_dispatch` trigger, so it was never part of the normal pipeline. Its only job stopped at start and ran no step.

Evidence: run 49250318340, workflow `probe`, event `workflow_dispatch`, commit 4b9e1ca, failed at 09:04 UTC. Job 151518455117 `ping` shows conclusion `failure` and zero steps. Zero steps means the job stopped before `echo hello from the runner` could run, so the failure was not in the step. Commit 9383afc "Remove the runner probe" deleted the file.

Status: already fixed before this entry. No workflow changed for this task. The newest run on the head of `main` (571a27b) is green: schedule run 49260105360 and events run 49260096448, both success, and every check-run on 571a27b is success or skipped by its `if` guard.

Rule: a diagnostic workflow that has only a `workflow_dispatch` trigger does not belong on the default branch after its purpose is done. Remove it, or give it a real trigger and a check that can pass. Do not leave a hand-started probe on `main`, where a failure looks like a pipeline break.

## 2026-12-16 - stale self-check template copies failed the canonical comparison (K-11) - pre-push-audit, Orca, VacuaInterval, automations

Cause (K-11): P22 now compares every repository's `.github/self-check/self_check.py` with the canonical `scripts/self_check.py` in this repository, and P22 also checks that each repository's `.github/workflows/self-check.yml` equals the workflow rendered from that template. Three repositories held copies that were older than the canonical file: the Orca copy was 30010 bytes, and the VacuaInterval and automations copies were 29630 bytes, against 29691 bytes for the canonical file. The difference was only in comments, except that Orca's copy and workflow still had an extra `push:` trigger and the matching `if:` condition. A copy of the canonical file alone would not have passed the render check either, because the committed `self-check.yml` files came from the older template. The nightly workflow checker therefore failed on main with three P22 findings.

Evidence: run 49691754159 (workflow `workflow checker`, job `check`, step `Check every repository`), commit 02cf1b17. The step reported stale copies of the template in `KingVacua/Orca/.github/self-check/self_check.py`, `KingVacua/VacuaInterval/.github/self-check/self_check.py` and `KingVacua/automations/.github/self-check/self_check.py`. Both the canonical file and the three copies define `workflow_text(cron, keepalive_cron)` and `NotFound`, so the canonical file did not change shape in a way that an old copy could never match; a byte diff showed the real differences in comments and (in Orca) the extra trigger. The known causes K-1 to K-10 do not fit this break: this was not a missing secret, a push race, or another workflow failure, and no repo-name line was in the diff, so ignoring a line would have weakened P22.

Fix: in each of the three repositories, the canonical `scripts/self_check.py` was copied verbatim over `.github/self-check/self_check.py`, and `.github/workflows/self-check.yml` was re-rendered from the canonical template with the two cron lines that repository already used (Orca: `9-54/15 * * * *` and `7 4 1 * *`; VacuaInterval and automations: `9,24,39,54 * * * *` and `8 4 1 * *`). The canonical file was not changed. One PR per repository (Orca #27, VacuaInterval #73, automations #19) was opened, passed every check, and was merged. With the copies in line, P22 reported 0 findings and the next workflow checker run on main passed.

Rule (K-11): when the canonical `scripts/self_check.py` changes, copy it to every repository's `.github/self-check/self_check.py` and re-render every `.github/workflows/self-check.yml` from the new canonical template in the same change, keeping each repository's own cron lines. Never edit the canonical file to match an old copy, and never weaken the comparison to hide a stale copy.

## 2026-12-22 - daily digest failed with 403 on the open issues read (run 51090674729, commit eb8fc01)

Cause: the `digest` job in `.github/workflows/scheduled-job.yml` had no `permissions:` block (line 58). It inherited the top-level `permissions: contents: read` (lines 30-31), which sets every unlisted scope to `none`, so the built-in token had no `issues` permission. Both jobs call `readRepo()` in `jobs/github.mjs`, which reads the open issues list with `GET /repos/{repo}/issues?state=open&per_page=100&sort=created&direction=desc` (line 314). The `check` job allows that read because its job-level block grants `issues: write` (line 43), which includes read. The `digest` job had no such grant, so the API returned 403 and `scan()` turned the repository into an error row. `runDigest()` then printed one `Error:` line and set exit code 1. The report write and `writeFileAtomic()` were not the cause: the same stub write succeeds locally and in tests.

Evidence: run 51090674729 (workflow `schedule`, job `digest` 157759558266, commit eb8fc01, 15:05 UTC). Job annotations show `Run the daily digest` failed with `Process completed with exit code 1.` and the warning `Only KingVacua/automations was read, not all repositories. Add the GH_TOKEN secret.` The same warning appears on the `check` job of hourly run 51043712622 (job 157598048627) and that job succeeded, so the missing `GH_TOKEN` secret is not the failure. With a token present and the issues route returning 403, a local run printed exactly: `Error: 1 repository read(s) failed: /repos/KingVacua/automations/issues?state=open&per_page=100&sort=created&direction=desc -> 403 Forbidden [built-in token]` and exited 1. With no token at all, the old digest still tried a read and exited 0 on the public repository, which hid the problem; the new digest fails with one plain line instead.

Fix: added `permissions: contents: read` and `issues: read` to the `digest` job, with the `issues: read` comment tied to the `GET /repos/{repo}/issues` call. Added a guard in `runDigest()` that fails with one plain `Error:` line and writes no report when neither `GH_TOKEN` nor `GITHUB_TOKEN` is set. No check was weakened, no step was skipped, and the `check` job, `self-check.yml`, both cron lines and every other workflow were left alone. Tests cover the missing-token failure, the stubbed-client success, and the read-only `issues: read` job permission.

Rule: a job that reads issues needs `issues: read`; `issues: write` on another job does not cover it. When a workflow sets top-level `permissions:`, every job that calls an API outside `contents: read` must grant that read scope itself, tied to the exact API call. A report job that cannot authenticate must exit nonzero with one plain line and write no report, never fall back to a partial report on a green run.

## 2026-12-25 - stale-run concurrency group keyed on the commit id cancelled nothing (K-12) - automations

Cause (K-12): `.github/workflows/ci.yml` set `group: ${{ github.workflow }}-${{ github.ref }}-${{ github.sha }}` with `cancel-in-progress: true`. Each new commit made a new group, so a stale run for the same branch kept running after a new push and kept burning minutes.

Evidence: the `concurrency` block in `ci.yml` on 2026-12-25 had the commit id in the group with `cancel-in-progress: true`; P13 and P74 accepted the old shape, and `tests/scheduler.test.mjs` only checks the scheduled workflows.

Fix: `ci.yml` now uses `group: ${{ github.workflow }}-${{ github.ref }}` with `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`: a new pull request push cancels the stale run on the same ref, and a push to `main`, a schedule or a manual dispatch never cancels a run. Every job and check is unchanged. `AGENTS.md` records the process rules.

Rule (K-12): cancel stale pull request runs with a workflow-and-ref group and `cancel-in-progress: ${{ github.event_name == 'pull_request' }}` on a read-only job; never put `github.sha` in the group together with `cancel-in-progress: true`, and never cancel a required check on `main`. Leave the shared `self-check-template.yml` copy untouched. Run `npm test` after changing a workflow.

