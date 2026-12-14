// Timer tasks. The timer passes the task name, for example "check".
// "check" runs every hour and turns the run red when a repo gets a new broken run.
// "digest" runs once a day and writes a report of the last 24 hours.

import { appendFile, mkdir, writeFile } from "node:fs/promises";
import {
  listRepos,
  mode,
  readKnown,
  readRepo,
  saveKnown,
  thisRepository,
  only,
} from "./github.mjs";
import { mergeState } from "./state.mjs";

const HOURS = 24;

function hoursAgo(hours) {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

function ago(iso) {
  if (!iso) return "never";
  const hours = Math.floor((Date.now() - new Date(iso).getTime()) / 3600000);
  if (hours < 1) return "under 1h";
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

async function scan(since) {
  const repos = await listRepos();
  const rows = [];
  for (const repo of repos) {
    const row = await readRepo(repo, since);
    // A broken run in this repository must not make every later check red,
    // because the check itself is a run of this repository.
    if (repo.full === thisRepository) row.failedRuns = [];
    rows.push(row);
  }
  return rows;
}

function modeLine() {
  if (mode === "account") return `Read all repositories of the account.`;
  const where = thisRepository || "the repository this workflow runs in";
  return (
    `No GH_TOKEN secret is set, so only ${where} was read. ` +
    `Add the GH_TOKEN secret to read every repository.`
  );
}

// Puts a warning on the run itself, not only in the summary text.
function warnNoToken() {
  if (mode === "account") return;
  const where = thisRepository || "the repository this workflow runs in";
  console.log(
    `::warning title=GH_TOKEN secret missing::Only ${where} was read, not all repositories. ` +
      `Add the GH_TOKEN secret.`
  );
}

function table(head, rows) {
  return [
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

const tasks = {
  // Runs every hour.
  check: async () => {
    warnNoToken();
    const since = hoursAgo(HOURS);
    const rows = await scan(since);
    const broken = rows.flatMap((row) =>
      row.failedRuns.map((run) => ({ repo: row.full, ...run }))
    );

    // The known list is the memory between runs. It lives in an issue.
    let known = { number: null, failures: {} };
    let stateError = "";
    try {
      known = await readKnown();
    } catch (error) {
      stateError = error.message;
    }

    const { next, fresh } = mergeState(known.failures, broken);

    if (!stateError) {
      const before = Object.keys(known.failures).sort().join("\n");
      const after = Object.keys(next).sort().join("\n");
      if (before !== after || !known.number) {
        try {
          await saveKnown(known.number, next);
          console.log(`Saved ${Object.keys(next).length} known failure(s).`);
        } catch (error) {
          stateError = error.message;
        }
      }
    }

    const lines = [
      `### Hourly check`,
      ``,
      `Window: last ${HOURS} hours. Repositories read: ${rows.length}.`,
      `Alarm: ${fresh.length} new, ${broken.length - fresh.length} known.`,
      ``,
      table(
        ["Repository", "Commits", "Issues opened", "Open issues", "Open PRs", "Broken runs"],
        rows.map((row) => [
          row.full,
          row.commits,
          row.issuesOpened,
          row.openIssues,
          row.openPulls,
          row.failedRuns.length,
        ])
      ),
      ``,
    ];

    lines.push(`#### New since the last check: ${fresh.length}`);
    if (fresh.length) {
      for (const run of fresh) lines.push(`- [${run.name}](${run.url}) in ${run.repo}`);
    } else {
      lines.push("None.");
    }

    lines.push(``, `#### Known broken runs, already reported: ${broken.length - fresh.length}`);
    if (broken.length - fresh.length) {
      for (const run of broken) {
        const before = next[run.url];
        if (before && known.failures[run.url]) {
          lines.push(
            `- [${run.name}](${run.url}) in ${run.repo}, first seen ${ago(before.firstSeen)} ago`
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
        `Alarm is off this run: the known list could not be read or saved (${stateError}).`
      );
    }
    lines.push("", modeLine());
    if (only.length) lines.push(`Limited to: ${only.join(", ")}.`);

    const text = lines.join("\n");
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, text + "\n");
    }

    // A red run is the alarm. GitHub sends you a mail for a failed run.
    // Old failures stay in the summary and do not ring again.
    if (!stateError && fresh.length > 0) {
      console.error(`Attention: ${fresh.length} new broken run(s).`);
      process.exitCode = 1;
    }
    if (stateError) {
      // Shows the reason on the run page and in the Checks tab.
      console.log(`::error::Alarm off: ${stateError}`);
    }
  },

  // Runs once a day at 07:00 UTC.
  digest: async () => {
    warnNoToken();
    const since = hoursAgo(HOURS);
    const rows = await scan(since);

    const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
    const broken = rows.reduce((total, row) => total + row.failedRuns.length, 0);
    const lines = [
      `# Daily digest`,
      ``,
      `${new Date().toISOString()} — last ${HOURS} hours, ${rows.length} repositories.`,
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
          row.commits,
          row.issuesOpened,
          row.mergedPulls,
          row.failedRuns.length,
          row.openIssues,
          row.openPulls,
          ago(row.pushedAt),
        ])
      ),
      ``,
    ];

    const busy = rows.filter((row) => row.commits > 0).length;
    const quiet = rows.filter((row) => ago(row.pushedAt).endsWith("d")).length;
    lines.push(`Repositories with a push in the window: ${busy}.`);
    lines.push(`Repositories with no push for 2 days or more: ${quiet}.`);
    lines.push("");
    lines.push(modeLine());
    if (rows.some((row) => row.capped)) {
      lines.push("A list reached 100 items, so its count is the lowest possible number.");
    }

    const text = lines.join("\n");
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, text + "\n");
    }

    // The workflow uploads this file, so you can open it later.
    await mkdir("reports", { recursive: true });
    await writeFile("reports/digest.md", text + "\n", "utf8");
    console.log("Wrote reports/digest.md");
  },
};

const name = process.argv[2] || "check";
const task = tasks[name];

if (!task) {
  console.error(`Unknown task "${name}". Use: ${Object.keys(tasks).join(", ")}`);
  process.exit(1);
}

task().catch((error) => {
  console.error("Run failed:", error.message);
  process.exit(1);
});
