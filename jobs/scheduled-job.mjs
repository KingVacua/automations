// One timer run. The timer passes the task name, for example "check".
// Put the real work inside each task. The runner stops after the timeout set
// in .github/workflows/scheduled-job.yml, so keep one run short.

import { appendFile } from "node:fs/promises";

const tasks = {
  // Runs every hour.
  check: async () => "Hourly check: no work set yet.",

  // Runs once a day at 07:00 UTC.
  digest: async () => "Daily digest: no work set yet.",
};

const name = process.argv[2] || "check";

async function main() {
  const task = tasks[name];
  if (!task) {
    throw new Error(`Unknown task "${name}". Use: ${Object.keys(tasks).join(", ")}`);
  }

  const started = new Date().toISOString();
  const line = await task();
  console.log(line);
  console.log(`Task "${name}" finished at ${new Date().toISOString()}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `### Timer task: ${name}\n\n- ${line}\n- Started: ${started}\n`
    );
  }
}

main().catch((error) => {
  console.error("Run failed:", error.message);
  // A non-zero exit code marks the run as failed in GitHub.
  process.exit(1);
});
