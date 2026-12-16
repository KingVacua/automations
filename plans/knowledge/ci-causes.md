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
