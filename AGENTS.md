# AGENTS.md - KingVacua/automations

## Process rules

- Work on a branch; never commit to `main`.
- Open a pull request; merge only when every job passed (green). Never merge red.
- Never weaken, skip or remove a check, a rule, a guard or a gate count.
- Leave deploy workflows, other workflows, shared template copies and branch protection alone unless the task names them.
- Add every CI cause or new rule to `plans/knowledge/ci-causes.md` with Cause, Evidence, Fix and Rule lines.
- The `status` branch holds status snapshots; never write them to `main`.
- No bypass, no token in argv, no force-push, no `--no-verify` in CI, no `|| true` on a push.

## Local checks before push

- Tests: `npm test`.
- Scheduled workflow guards: `node --test tests/scheduler.test.mjs`.
- Local audit: `bash hooks/pre-push-audit.sh --check`.

## When a job fails

- Read the failing job log and the matching entry in `plans/knowledge/ci-causes.md`.
- Reproduce locally with `npm test`, fix the cause, never silence the job, then push and wait for every job to pass.

## Required checks on main

- `test`, `handle`, `Render the template and compare`.
