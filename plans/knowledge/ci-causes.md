# CI causes

One entry per live break. Each entry names the cause, the evidence, and the rule that stops it coming back.

## 2026-12-14 - probe workflow (run 49250318340, commit 4b9e1ca) - fixed by removal

Cause: `probe.yml` was a hand-started diagnostic workflow on the default branch. It had only a `workflow_dispatch` trigger, so it was never part of the normal pipeline. Its only job stopped at start and ran no step.

Evidence: run 49250318340, workflow `probe`, event `workflow_dispatch`, commit 4b9e1ca, failed at 09:04 UTC. Job 151518455117 `ping` shows conclusion `failure` and zero steps. Zero steps means the job stopped before `echo hello from the runner` could run, so the failure was not in the step. Commit 9383afc "Remove the runner probe" deleted the file.

Status: already fixed before this entry. No workflow changed for this task. The newest run on the head of `main` (571a27b) is green: schedule run 49260105360 and events run 49260096448, both success, and every check-run on 571a27b is success or skipped by its `if` guard.

Rule: a diagnostic workflow that has only a `workflow_dispatch` trigger does not belong on the default branch after its purpose is done. Remove it, or give it a real trigger and a check that can pass. Do not leave a hand-started probe on `main`, where a failure looks like a pipeline break.
