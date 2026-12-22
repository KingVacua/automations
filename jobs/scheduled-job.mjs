// Timer tasks. The timer passes the task name, for example "check".
// "check" runs every hour and turns the run red when a repo gets a new broken run.
// "digest" runs once a day and writes a report of the last 24 hours.

import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  listRepos,
  mode,
  readKnown,
  readRepo,
  saveKnown,
  thisRepository,
  only,
  tokenSource,
} from "./github.mjs";
import { mergeState, validateKnownFailures } from "./state.mjs";
import {
  createError,
  describeError,
  isRecord,
  isValidGithubUrl,
  isValidRepoName,
  mdCell,
  oneLine,
  redact,
  safeMessage,
  writeFileAtomic,
} from "./safe.mjs";

const HOURS = 24;

function hoursAgo(hours, now) {
  return new Date(now.getTime() - hours * 60 * 60 * 1000);
}

function ago(iso, now) {
  if (!iso) return "never";
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "never";
  const hours = Math.floor((now.getTime() - time) / 3600000);
  if (hours < 1) return "under 1h";
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function errorRow(repo, message) {
  return {
    full: repo.full,
    error: safeMessage(message, 300),
    pushedAt: null,
    openIssues: 0,
    openPulls: 0,
    issuesOpened: 0,
    commits: 0,
    mergedPulls: 0,
    failedRuns: [],
    capped: false,
  };
}

function validateRow(row, full) {
  if (!isRecord(row) || row.full !== full) {
    throw createError("Repository data is invalid", "DATA");
  }
  for (const key of ["openIssues", "openPulls", "issuesOpened", "commits", "mergedPulls"]) {
    if (!Number.isFinite(row[key]) || row[key] < 0) {
      throw createError("Repository data is invalid", "DATA");
    }
  }
  if (!Array.isArray(row.failedRuns)) {
    throw createError("Repository data is invalid", "DATA");
  }
  for (const run of row.failedRuns) {
    if (!isRecord(run) || typeof run.name !== "string" || !isValidGithubUrl(run.url)) {
      throw createError("Repository data is invalid", "DATA");
    }
  }
  return row;
}

async function scan(since, d) {
  const repos = await d.listRepos();
  if (!Array.isArray(repos)) throw createError("Repository list is invalid", "DATA");
  const rows = [];
  let stopped = false;
  for (const repo of repos) {
    if (!isRecord(repo) || !isValidRepoName(repo.full)) {
      throw createError("Repository list is invalid", "DATA");
    }
    if (stopped) {
      rows.push(errorRow(repo, "not read: GitHub API limit"));
      continue;
    }
    if (typeof repo.error === "string" && repo.error) {
      rows.push(errorRow(repo, repo.error));
      continue;
    }
    try {
      const row = validateRow(await d.readRepo(repo, since), repo.full);
      // A broken run in this repository must not make every later check red,
      // because the check itself is a run of this repository.
      if (repo.full === d.thisRepository) row.failedRuns = [];
      rows.push(row);
    } catch (error) {
      const message = describeError(error);
      rows.push(errorRow(repo, message));
      if (error && (error.code === "RATE_LIMIT" || /rate limit/i.test(message))) stopped = true;
    }
  }
  return rows;
}

function modeLine(d) {
  if (d.mode === "account") return "Read all repositories of the account.";
  const where = safeMessage(d.thisRepository || "the repository this workflow runs in", 120);
  return (
    `No GH_TOKEN secret is set, so only ${where} was read. ` +
    `Add the GH_TOKEN secret to read every repository.`
  );
}

// Puts a warning on the run itself, not only in the summary text.
function warnNoToken(d) {
  if (d.mode === "account") return;
  const where = safeMessage(d.thisRepository || "the repository this workflow runs in", 120);
  console.log(
    `::warning title=GH_TOKEN secret missing::Only ${where} was read, not all repositories. ` +
      `Add the GH_TOKEN secret.`
  );
}

function table(head, rows) {
  return [
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map((cell) => mdCell(cell, 300)).join(" | ")} |`),
  ].join("\n");
}

function mdLink(name, url) {
  const text = safeMessage(name, 160).replace(/[[\]]/g, "");
  const href = redact(url).replace(/\)/g, "%29");
  return `[${text}](${href})`;
}

function failureList(rows) {
  const failed = rows.filter((row) => row.error);
  if (!failed.length) return [];
  const lines = ["", `#### Repository read failures: ${failed.length}`];
  for (const row of failed) {
    lines.push(`- ${mdCell(row.full, 120)}: ${mdCell(row.error, 300)}`);
  }
  return lines;
}

async function summarize(d, text) {
  if (!d.appendSummary) return "";
  try {
    await d.appendSummary(text);
    return "";
  } catch {
    return "step summary could not be written";
  }
}

async function runCheck(d) {
  warnNoToken(d);
  const since = hoursAgo(HOURS, d.now);
  const rows = await scan(since, d);
  const rowErrors = rows.filter((row) => row.error);
  const faults = [];
  if (rowErrors.length) {
    faults.push(
      `${rowErrors.length} repository read(s) failed: ${rowErrors[0].error}`
    );
  }
  const broken = rows
    .filter((row) => !row.error)
    .flatMap((row) => row.failedRuns.map((run) => ({ repo: row.full, ...run })));

  // The known list is the memory between runs. It lives in an issue.
  let known = { number: null, failures: {}, closed: false };
  let stateError = "";
  try {
    known = await d.readKnown();
    if (
      !isRecord(known) ||
      (known.number !== null &&
        known.number !== undefined &&
        (!Number.isInteger(known.number) || known.number <= 0)) ||
      !isRecord(known.failures) ||
      (known.closed !== undefined && typeof known.closed !== "boolean")
    ) {
      throw createError("Known state is invalid", "DATA");
    }
    validateKnownFailures(known.failures);
  } catch (error) {
    stateError = describeError(error);
  }

  let next = {};
  let fresh = [];
  if (!stateError) {
    try {
      ({ next, fresh } = mergeState(known.failures, broken, d.now));
    } catch (error) {
      stateError = describeError(error);
    }
  }

  if (!stateError && !rowErrors.length) {
    const before = Object.keys(known.failures).sort().join("\n");
    const after = Object.keys(next).sort().join("\n");
    const shouldReopen = known.closed === true && fresh.length > 0;
    if (before !== after || !known.number || shouldReopen) {
      try {
        await d.saveKnown(known.number, next, { reopen: shouldReopen });
        d.log(`Saved ${Object.keys(next).length} known failure(s).`);
      } catch (error) {
        stateError = describeError(error);
      }
    }
  } else if (!stateError && rowErrors.length) {
    stateError = "known list was not updated because one or more repositories could not be read";
  }
  if (stateError) faults.push(stateError);

  const lines = [
    `### Hourly check`,
    ``,
    `Window: last ${HOURS} hours. Repositories read: ${rows.length - rowErrors.length}.`,
    `Alarm: ${fresh.length} new, ${broken.length - fresh.length} known.`,
    ``,
    table(
      ["Repository", "Commits", "Issues opened", "Open issues", "Open PRs", "Broken runs"],
      rows.map((row) => [
        row.full,
        row.error ? "read failed" : row.commits,
        row.error ? "-" : row.issuesOpened,
        row.error ? "-" : row.openIssues,
        row.error ? "-" : row.openPulls,
        row.error ? "-" : row.failedRuns.length,
      ])
    ),
    ``,
  ];

  lines.push(...failureList(rows));

  lines.push(``, `#### New since the last check: ${fresh.length}`);
  if (fresh.length) {
    for (const run of fresh) lines.push(`- ${mdLink(run.name, run.url)} in ${mdCell(run.repo, 120)}`);
  } else {
    lines.push("None.");
  }

  lines.push(``, `#### Known broken runs, already reported: ${broken.length - fresh.length}`);
  if (broken.length - fresh.length) {
    for (const run of broken) {
      const before = Object.prototype.hasOwnProperty.call(next, run.url) ? next[run.url] : null;
      if (before && Object.prototype.hasOwnProperty.call(known.failures, run.url)) {
        lines.push(
          `- ${mdLink(run.name, run.url)} in ${mdCell(run.repo, 120)}, first seen ${ago(
            before.firstSeen,
            d.now
          )} ago`
        );
      }
    }
  } else {
    lines.push("None.");
  }

  if (!broken.length) lines.push("", "No broken run in the window.");
  if (stateError) {
    lines.push(
      "",
      `Alarm is off this run: the known list could not be read or saved (${mdCell(stateError, 300)}).`
    );
  }
  lines.push("", modeLine(d));
  if (Array.isArray(d.only) && d.only.length) {
    lines.push(`Limited to: ${d.only.map((name) => mdCell(name, 120)).join(", ")}.`);
  }

  const text = lines.join("\n");
  d.log(text);
  const summaryFault = await summarize(d, text + "\n");
  if (summaryFault) faults.push(summaryFault);

  // A red run is the alarm. GitHub sends you a mail for a failed run.
  // Old failures stay in the summary and do not ring again.
  if (!stateError && !rowErrors.length && fresh.length > 0) {
    console.error(`Attention: ${fresh.length} new broken run(s).`);
    process.exitCode = 1;
  }
  if (faults.length) {
    console.error(`Error: ${safeMessage(faults[0], 400)}`);
    process.exitCode = 1;
  }
}

async function runDigest(d) {
  if (d.tokenSource === "no token") {
    console.error("Error: GitHub token is missing. Set GH_TOKEN or GITHUB_TOKEN to run the digest.");
    process.exitCode = 1;
    return;
  }
  warnNoToken(d);
  const since = hoursAgo(HOURS, d.now);
  const rows = await scan(since, d);
  const rowErrors = rows.filter((row) => row.error);
  const faults = [];
  if (rowErrors.length) {
    faults.push(`${rowErrors.length} repository read(s) failed: ${rowErrors[0].error}`);
  }

  const goodRows = rows.filter((row) => !row.error);
  const sum = (key) => goodRows.reduce((total, row) => total + row[key], 0);
  const broken = goodRows.reduce((total, row) => total + row.failedRuns.length, 0);
  const lines = [
    `# Daily digest`,
    ``,
    `${d.now.toISOString()} — last ${HOURS} hours, ${rows.length} repositories.`,
    ``,
    `Totals: ${sum("commits")} commits, ${sum("issuesOpened")} issues opened, ` +
      `${sum("mergedPulls")} pull requests merged, ${broken} broken runs.`,
    ``,
    table(
      [
        "Repository",
        "Commits",
        "Issues opened",
        "PRs merged",
        "Broken runs",
        "Open issues",
        "Open PRs",
        "Last push",
      ],
      rows.map((row) => [
        row.full,
        row.error ? "read failed" : row.commits,
        row.error ? "-" : row.issuesOpened,
        row.error ? "-" : row.mergedPulls,
        row.error ? "-" : row.failedRuns.length,
        row.error ? "-" : row.openIssues,
        row.error ? "-" : row.openPulls,
        row.error ? "-" : ago(row.pushedAt, d.now),
      ])
    ),
    ``,
  ];

  lines.push(...failureList(rows));

  const busy = goodRows.filter((row) => row.commits > 0).length;
  const quiet = goodRows.filter((row) => ago(row.pushedAt, d.now).endsWith("d")).length;
  lines.push(`Repositories with a push in the window: ${busy}.`);
  lines.push(`Repositories with no push for 2 days or more: ${quiet}.`);
  lines.push("");
  lines.push(modeLine(d));
  if (goodRows.some((row) => row.capped)) {
    lines.push("A list reached 100 items, so its count is the lowest possible number.");
  }

  const text = lines.join("\n");
  d.log(text);
  const summaryFault = await summarize(d, text + "\n");
  if (summaryFault) faults.push(summaryFault);

  // The workflow uploads this file, so you can open it later.
  try {
    await d.writeFile("reports/digest.md", text + "\n");
    d.log("Wrote reports/digest.md");
  } catch (error) {
    faults.push(describeError(error));
  }
  if (faults.length) {
    console.error(`Error: ${safeMessage(faults[0], 400)}`);
    process.exitCode = 1;
  }
}

const tasks = {
  check: runCheck,
  digest: runDigest,
};

export async function runTask(name = "check", options = {}) {
  if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(tasks, name)) {
    throw createError(`unknown task "${safeMessage(name, 40)}"; use check or digest`, "ARG");
  }
  const now = options && options.now !== undefined ? options.now : new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw createError("invalid run time", "ARG");
  }
  const overrides = isRecord(options) && isRecord(options.deps) ? options.deps : {};
  const d = {
    now,
    listRepos,
    mode,
    readKnown,
    readRepo,
    saveKnown,
    thisRepository,
    only,
    tokenSource,
    log: (line) => console.log(line),
    appendSummary: async (text) => {
      if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
      }
    },
    writeFile: writeFileAtomic,
    ...overrides,
  };
  return tasks[name](d);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1) throw createError("usage: scheduled-job.mjs [check|digest]", "ARG");
  if (args.length && args[0].startsWith("-")) {
    throw createError(`unknown option "${safeMessage(args[0], 40)}"`, "ARG");
  }
  await runTask(args[0] || "check");
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    console.error(`Error: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
