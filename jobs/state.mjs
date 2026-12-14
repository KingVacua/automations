// Keeps the alarm quiet for a failure that was already reported.
// The list lives in the "Known broken runs" issue of this repository.

// Merges the failures of this run with the failures from the previous check.
// A failure is new only when its address is not in the previous list.
// A failure that is gone from this run drops out of the list, so it can alarm
// again if it comes back later.
export function mergeState(known, failures, now = new Date()) {
  const next = {};
  const fresh = [];

  for (const run of failures) {
    const before = known[run.url];
    if (before) {
      next[run.url] = before;
    } else {
      fresh.push(run);
      next[run.url] = {
        repo: run.repo,
        name: run.name,
        firstSeen: now.toISOString(),
      };
    }
  }

  return { next, fresh };
}
