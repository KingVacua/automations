#!/usr/bin/env node
// Measures the size and spread of every repository, writes a report, and
// starts compression where a repository grew past a limit. Runs once a week.
//
// "Compression" is work that makes a repository smaller: move a check that is
// copied in every repository to KingVacua/pre-push-audit, split one file that
// got too big, or delete a file that git should ignore. This job changes no
// file in another repository. It opens one issue there, so the work is written
// down and can be done as a small change.
//
// How to run: node jobs/complexity.mjs
// With the GH_TOKEN secret it measures every repository and opens the issues.
// Without it, it measures the public repositories and opens no issue.

import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { listRepos, mode, only, thisRepository } from "./github.mjs";

// A repository past any of these limits has more places to keep correct than
// one weekly review can hold. The numbers are on purpose low for these small
// repositories, so the alarm comes before the work becomes hard.
export const LIMITS = {
  files: 400,
  sizeKb: 3000,
  largestKb: 250,
  workflows: 12,
};

// The most issues one run may open or update. A scan must not flood the
// account when many repositories cross a limit in the same week.
export const MAX_TRIGGERS = 6;

// A folder with generated, vendored or cached files is not work to keep
// correct, and "compressing" it means nothing. Do not count it. The same rule
// holds for an asset: a picture or a font is not source code to compress.
const SKIP_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  "site-packages",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "dist",
  "build",
  "vendor",
  "coverage",
  "clones",
]);

// The same rule for single files that a tool writes, and for binary assets.
const SKIP_FILES = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)[^/]+\.lock$/,
  /\.min\.(js|css)$/,
  /\.map$/,
  /\.(png|jpe?g|gif|webp|avif|ico|svg|pdf|zip|gz|tgz|7z|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|webm|mov|psd|blend|glb|gltf|jar|exe|dll|so|dylib|bin|pyc|class|wasm)$/i,
];

export function counted(path) {
  const parts = path.split("/");
  // The last part is the file name, so a folder name only counts above it.
  if (parts.slice(0, -1).some((part) => SKIP_DIRS.has(part))) return false;
  return !SKIP_FILES.some((pattern) => pattern.test(path));
}

// Turns the file list of one repository into the numbers the report shows.
// `entries` is [{ path, size }], where size is in bytes.
export function summarize(entries, limits = LIMITS) {
  const files = entries.filter((entry) => counted(entry.path));
  const bytes = files.reduce((total, entry) => total + entry.size, 0);
  const sizeKb = Math.round(bytes / 1024);

  const largest = [...files]
    .sort((a, b) => b.size - a.size)
    .slice(0, 10)
    .map((entry) => ({ path: entry.path, kb: Math.round(entry.size / 1024) }));

  const workflows = files.filter((entry) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(entry.path)
  ).length;

  const over = [];
  if (files.length > limits.files) {
    over.push({ metric: "files", value: files.length, limit: limits.files });
  }
  if (sizeKb > limits.sizeKb) {
    over.push({ metric: "size", value: sizeKb, limit: limits.sizeKb, unit: "KB" });
  }
  if ((largest[0]?.kb || 0) > limits.largestKb) {
    over.push({
      metric: "largest file",
      value: largest[0].kb,
      limit: limits.largestKb,
      unit: "KB",
      path: largest[0].path,
    });
  }
  if (workflows > limits.workflows) {
    over.push({ metric: "workflows", value: workflows, limit: limits.workflows });
  }

  return { files: files.length, sizeKb, largest, workflows, over };
}

// --- the API ---------------------------------------------------------------

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";

// One call to the REST API. The token travels in a header, never in argv.
export async function api(path, options = {}) {
  const res = await fetch("https://api.github.com" + path, {
    method: options.method || "GET",
    body: options.body,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "automations-complexity",
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
  });

  if (!res.ok) {
    if (
      (res.status === 403 || res.status === 429) &&
      res.headers.get("x-ratelimit-remaining") === "0"
    ) {
      const reset = new Date(Number(res.headers.get("x-ratelimit-reset")) * 1000);
      throw new Error(
        `GitHub rate limit reached. It resets at ${reset.toISOString()}. ` +
          "Set the GH_TOKEN secret to raise the limit from 60 to 5000 requests an hour."
      );
    }
    throw new Error(`${path} -> ${res.status} ${res.statusText}`);
  }

  return res.json();
}

// Reads the file list of the default branch. Each tree entry carries the size
// of its blob, so two calls give the number of files and the bytes of each.
// A large repository comes back cut short; `truncated` says so.
export async function readTree(repo, call = api) {
  let branch = repo.branch;
  if (!branch) {
    const data = await call(`/repos/${repo.full}`);
    branch = data.default_branch || "main";
  }
  const tree = await call(
    `/repos/${repo.full}/git/trees/${encodeURIComponent(branch)}?recursive=1`
  );
  return {
    files: (tree.tree || [])
      .filter((entry) => entry.type === "blob")
      .map((entry) => ({ path: entry.path, size: entry.size || 0 })),
    truncated: Boolean(tree.truncated),
  };
}

// Without the GH_TOKEN secret the built-in token cannot list the account's
// repositories, but it can read the public ones. Measure those, so a missing
// secret narrows the check to public repositories instead of stopping it.
export async function publicRepos(owner, call = api) {
  const repos = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await call(
      `/users/${owner}/repos?per_page=100&type=owner&sort=pushed&page=${page}`
    );
    for (const repo of batch) repos.push({ full: repo.full_name });
    if (batch.length < 100) break;
  }
  return repos;
}

// The repositories this run measures. With the secret, every repository of the
// account. Without it, every public repository, and this one if the list fails.
async function reposToRead() {
  if (mode === "account" || only.length) return listRepos();
  const owner = (thisRepository || "").split("/")[0];
  if (!owner) return listRepos();
  try {
    const repos = await publicRepos(owner);
    return repos.length ? repos : listRepos();
  } catch (error) {
    console.error(
      `Could not list the public repositories of ${owner} (${error.message}). ` +
        "Measuring this repository only."
    );
    return listRepos();
  }
}

// --- the issue that starts the work ---------------------------------------

export function issueBody(repo, result, now = new Date()) {
  const lines = [
    "The weekly complexity check in `KingVacua/automations` measured this",
    "repository past a limit. Compression means making the repository smaller,",
    "so it costs less to keep correct.",
    "",
    `Measured: ${now.toISOString().slice(0, 10)}`,
    "",
    "```",
    `Files: ${comma(result.files)} (limit ${comma(LIMITS.files)})`,
    `Size: ${comma(result.sizeKb)} KB (limit ${comma(LIMITS.sizeKb)} KB)`,
    `Workflows: ${result.workflows} (limit ${LIMITS.workflows})`,
    "```",
    "",
    "Limits crossed:",
    "",
    ...result.over.map(limitLine),
    "",
    "Largest files:",
    "",
    "| File | KB |",
    "| --- | --- |",
    ...result.largest.map((file) => `| \`${file.path}\` | ${comma(file.kb)} |`),
    "",
    "How to compress, in this order:",
    "",
    "1. Move a check that is copied into this repository to `KingVacua/pre-push-audit`.",
    "2. Delete the part of the largest file that nothing imports, or split it along its seams.",
    "3. Add a generated file to `.gitignore`, or build it in CI instead of committing it.",
    "4. Merge two workflows that run the same steps.",
    "",
    "This issue is the trigger. Close it when every number is under its limit.",
    "The check edits this body on its next weekly run. It opens a new issue only",
    "when this one is closed and a limit is crossed again.",
    "",
  ];
  return lines.join("\n");
}

// Opens one issue in the repository, or updates the body of the open one.
// Returns "opened", "updated", "current" or "failed: <reason>".
// `call` is the API function; a test passes a fake one.
export async function trigger(repo, result, now = new Date(), call = api) {
  const title = `Compression needed: ${repo.full}`;
  const body = issueBody(repo, result, now);

  let open = null;
  try {
    const list = await call(`/repos/${repo.full}/issues?state=open&per_page=100`);
    open = list.find((issue) => !issue.pull_request && issue.title === title);
  } catch (error) {
    return `failed: ${error.message}`;
  }

  try {
    if (open) {
      if ((open.body || "").trim() === body.trim()) return "current";
      await call(`/repos/${repo.full}/issues/${open.number}`, {
        method: "PATCH",
        body: JSON.stringify({ body }),
      });
      return "updated";
    }
    await call(`/repos/${repo.full}/issues`, {
      method: "POST",
      body: JSON.stringify({ title, body }),
    });
    return "opened";
  } catch (error) {
    return `failed: ${error.message}`;
  }
}

// --- the scan and the report ----------------------------------------------

// Reads every repository. A rate limit stops the loop, because every later
// call would fail the same way. The report still shows what was read.
export async function scan(repos, call = api) {
  const rows = [];
  let stopped = false;

  for (const repo of repos) {
    if (stopped) {
      rows.push({
        repo,
        error: "not read: GitHub API limit",
        files: 0,
        sizeKb: 0,
        largest: [],
        workflows: 0,
        over: [],
        trigger: "-",
      });
      continue;
    }
    try {
      const tree = await readTree(repo, call);
      rows.push({
        repo,
        truncated: tree.truncated,
        trigger: "-",
        ...summarize(tree.files),
      });
    } catch (error) {
      rows.push({
        repo,
        error: error.message,
        files: 0,
        sizeKb: 0,
        largest: [],
        workflows: 0,
        over: [],
        trigger: "-",
      });
      if (error.message.includes("rate limit")) stopped = true;
    }
  }

  return rows;
}

function comma(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// A workflow command carries its text on one line. A percent sign and a line
// break change the meaning of the line, so write them as escape codes.
function escapeCommand(text) {
  return String(text)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

// Warns on the run page with the name of the repository. A warning does not
// change the run result, so the run stays green and the self-check does not
// re-run it. `title` and `message` go on one line each.
export function warning(title, message) {
  console.log(`::warning title=${escapeCommand(title)}::${escapeCommand(message)}`);
}

// Says on the run page that the secret is missing, so a run that opens no
// issue is explained in the first line of the summary.
export function tokenWarning() {
  if (mode === "account") return null;
  return {
    title: "GH_TOKEN secret missing",
    message:
      "No issue was opened. Add the GH_TOKEN secret to open the compression issues.",
  };
}

// Turns a repository that could not be read into warnings with its name. One
// warning per reason: a bad token fails every read with the same text, and a
// run page with one line per repository would hide the reason.
export function readWarnings(rows, shown = 5) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.error) continue;
    const group = groups.get(row.error) || [];
    group.push(row.repo.full);
    groups.set(row.error, group);
  }

  const out = [];
  for (const [error, repos] of groups) {
    const title =
      repos.length === 1
        ? `Complexity read failed for ${repos[0]}`
        : `Complexity read failed for ${repos.length} repositories`;
    const names = repos.slice(0, shown).join(", ");
    const more = repos.length > shown ? ` and ${repos.length - shown} more` : "";
    out.push({ title, message: `${names}${more}: ${error}` });
  }
  return out;
}

// Turns the trigger state of every row into the warnings the run page shows.
// A trigger that failed, and a trigger that was skipped, appear here with the
// repository name, so a bad GH_TOKEN cannot hide behind the report.
export function triggerWarnings(rows) {
  const out = [];
  for (const row of rows) {
    const state = row.trigger || "";
    if (state.startsWith("failed:")) {
      out.push({
        title: `Compression trigger failed for ${row.repo.full}`,
        message: state.slice("failed:".length).trim(),
      });
    } else if (state.startsWith("not triggered:")) {
      out.push({
        title: `Compression trigger skipped for ${row.repo.full}`,
        message: state.slice("not triggered:".length).trim(),
      });
    }
  }
  return out;
}

function limitLine(item) {
  const unit = item.unit ? ` ${item.unit}` : "";
  const where = item.path ? ` (${item.path})` : "";
  return `- ${item.metric}: ${comma(item.value)}${unit}${where}, limit ${comma(item.limit)}${unit}`;
}

function table(head, rows) {
  return [
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

export function renderReport(rows, read, triggers, now = new Date()) {
  const total = (key) => rows.reduce((sum, row) => sum + (row[key] || 0), 0);
  const over = rows.filter((row) => !row.error && row.over.length);
  const lines = [
    "# Systems complexity",
    "",
    `${now.toISOString()} — ${rows.length} repositories, weekly check.`,
    "",
    `Read: ${read} of ${rows.length} repositories. ` +
      `Totals: ${total("files")} files, ${total("sizeKb")} KB, ` +
      `${total("workflows")} workflows. Repositories over a limit: ${over.length}.`,
    "",
  ];

  if (read < rows.length) {
    lines.push("A repository that could not be read has no numbers and no trigger.", "");
  }

  lines.push(
    table(
      [
        "Repository",
        "Files",
        "Size (KB)",
        "Largest (KB)",
        "Workflows",
        "Limits crossed",
        "Trigger",
      ],
      rows.map((row) => [
        row.repo.full,
        row.error ? "read failed" : row.files,
        row.error ? "-" : row.sizeKb,
        row.error || !row.largest.length ? "-" : row.largest[0].kb,
        row.error ? "-" : row.workflows,
        row.error
          ? row.error
          : row.over.length
            ? row.over.map((item) => item.metric).join(", ")
            : "none",
        row.trigger,
      ])
    ),
    ""
  );

  lines.push(`#### Compression triggers: ${triggers.length}`);
  if (triggers.length) {
    for (const line of triggers) lines.push(`- ${line}`);
  } else {
    lines.push("None.");
  }

  if (over.length) {
    lines.push("", "#### What crossed a limit");
    for (const row of over) {
      const largest = row.largest[0];
      lines.push(
        `- ${row.repo.full}: ${row.over.map((item) => item.metric).join(", ")}` +
          (largest ? `; largest file \`${largest.path}\` (${largest.kb} KB)` : "")
      );
    }
  }

  lines.push(
    "",
    `Limits: ${LIMITS.files} files, ${LIMITS.sizeKb} KB, ` +
      `${LIMITS.largestKb} KB for one file, ${LIMITS.workflows} workflows.`,
    "A binary asset, a lockfile, a build output and a generated folder are not counted."
  );

  if (mode !== "account") {
    lines.push(
      "",
      "No GH_TOKEN secret is set, so no issue was opened and private repositories " +
        "were not measured. Add the GH_TOKEN secret to measure every repository " +
        "and open the compression issues."
    );
  }

  if (rows.some((row) => row.truncated)) {
    lines.push("A file list came back cut short, so its numbers are the lowest possible.");
  }

  return lines.join("\n") + "\n";
}

export async function run(now = new Date()) {
  const repos = await reposToRead();
  const rows = await scan(repos);
  const read = rows.filter((row) => !row.error).length;
  const over = rows.filter((row) => !row.error && row.over.length);
  const triggers = [];

  // A trigger writes an issue, so it needs the token that sees every
  // repository. The built-in token sees only this one.
  if (over.length && mode === "account") {
    for (const row of over.slice(0, MAX_TRIGGERS)) {
      row.trigger = await trigger(row.repo, row, now);
      triggers.push(`${row.repo.full}: ${row.trigger}`);
    }
    if (over.length > MAX_TRIGGERS) {
      triggers.push(
        `${over.length - MAX_TRIGGERS} more repository(ies) over a limit, ` +
          `not triggered this run (limit ${MAX_TRIGGERS}).`
      );
    }
  } else if (over.length) {
    for (const row of over) row.trigger = "not triggered: no GH_TOKEN";
  }

  const text = renderReport(rows, read, triggers, now);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  }

  await mkdir("reports", { recursive: true });
  await writeFile("reports/complexity.md", text, "utf8");
  await writeFile(
    "reports/complexity.json",
    JSON.stringify(
      {
        measuredAt: now.toISOString(),
        limits: LIMITS,
        repositories: rows.map((row) => ({
          repo: row.repo.full,
          error: row.error || null,
          files: row.files,
          sizeKb: row.sizeKb,
          workflows: row.workflows,
          largest: row.largest,
          over: row.over,
          trigger: row.trigger,
        })),
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  console.log("Wrote reports/complexity.md and reports/complexity.json");

  // The missing secret comes first, because it explains every skipped trigger
  // below it on the run page.
  const missing = tokenWarning();
  if (missing) warning(missing.title, missing.message);

  // The issue is the trigger. The run stays green, so the self-check does not
  // re-run it; the warning shows on the run page.
  if (over.length) {
    warning(
      "Compression needed",
      `${over.length} ${over.length === 1 ? "repository is" : "repositories are"} over a limit.`
    );
  }

  // A read that failed, and a trigger that failed or was skipped, change
  // nothing in the report alone. Warn with the repository name so the failure
  // is visible without the report.
  for (const item of readWarnings(rows)) warning(item.title, item.message);
  for (const item of triggerWarnings(rows)) warning(item.title, item.message);
}

// Only a direct run scans. A test may import the functions above.
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  run().catch((error) => {
    console.error("Run failed:", error.message);
    process.exit(1);
  });
}
