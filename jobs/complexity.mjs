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

import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { listRepos, mode, only, thisRepository } from "./github.mjs";
import {
  MAX_API_BYTES,
  createError,
  describeError,
  escapeCommand,
  fetchJsonResponse,
  isRecord,
  isValidRepoName,
  mdCell,
  readJsonResponse,
  redact,
  safeMessage,
  writeFileAtomic,
} from "./safe.mjs";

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
  if (typeof path !== "string" || !path) {
    throw createError("file path is invalid", "DATA");
  }
  const parts = path.split("/");
  // The last part is the file name, so a folder name only counts above it.
  if (parts.slice(0, -1).some((part) => SKIP_DIRS.has(part))) return false;
  return !SKIP_FILES.some((pattern) => pattern.test(path));
}

// Turns the file list of one repository into the numbers the report shows.
// `entries` is [{ path, size }], where size is in bytes.
export function summarize(entries, limits = LIMITS) {
  if (!Array.isArray(entries)) throw createError("entries must be a list", "DATA");
  if (!isRecord(limits)) throw createError("limits are invalid", "ARG");
  for (const key of ["files", "sizeKb", "largestKb", "workflows"]) {
    if (typeof limits[key] !== "number" || !Number.isFinite(limits[key]) || limits[key] < 0) {
      throw createError("limits are invalid", "ARG");
    }
  }
  const clean = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.path !== "string" || !entry.path) {
      throw createError("file entry is invalid", "DATA");
    }
    if (typeof entry.size !== "number" || !Number.isFinite(entry.size) || entry.size < 0) {
      throw createError("file size is invalid", "DATA");
    }
    clean.push({ path: entry.path, size: entry.size });
  }
  const files = clean.filter((entry) => counted(entry.path));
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
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096 || /[\r\n]/.test(path)) {
    throw createError("GitHub API path is invalid", "ARG");
  }
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "automations-complexity",
    ...(options.body ? { "content-type": "application/json" } : {}),
    ...(token ? { authorization: "Bearer " + token } : {}),
  };
  const res = await fetchJsonResponse("https://api.github.com" + path, {
    method: options.method || "GET",
    body: options.body,
    headers,
  });
  if (!res || typeof res.status !== "number") {
    throw createError("GitHub API response is invalid", "DATA");
  }

  if (!res.ok) {
    const status = res.status;
    const header = (name) => {
      try {
        return res.headers && typeof res.headers.get === "function" ? res.headers.get(name) : null;
      } catch {
        return null;
      }
    };
    const remaining = header("x-ratelimit-remaining");
    const retryAfter = header("retry-after");
    if (status === 429 || (status === 403 && (remaining === "0" || retryAfter != null))) {
      const resetHeader = header("x-ratelimit-reset");
      const resetNumber = Number(resetHeader);
      let resetText = "";
      if (resetHeader && Number.isFinite(resetNumber) && resetNumber > 0) {
        const reset = new Date(resetNumber * 1000);
        if (!Number.isNaN(reset.getTime())) resetText = ` It resets at ${reset.toISOString()}.`;
      }
      throw createError(
        `GitHub rate limit reached.${resetText} Set the GH_TOKEN secret to raise the limit from 60 to 5000 requests an hour.`,
        "RATE_LIMIT"
      );
    }
    const statusText = safeMessage(res.statusText || "", 100);
    throw createError(`${path} -> ${status}${statusText ? " " + statusText : ""}`, "HTTP");
  }

  return readJsonResponse(res, MAX_API_BYTES);
}

// Reads the file list of the default branch. Each tree entry carries the size
// of its blob, so two calls give the number of files and the bytes of each.
// A large repository comes back cut short; `truncated` says so.
export async function readTree(repo, call = api) {
  if (!isRecord(repo) || !isValidRepoName(repo.full)) {
    throw createError("repository data is invalid", "ARG");
  }
  let branch = repo.branch;
  if (!branch) {
    const data = await call(`/repos/${repo.full}`);
    if (!isRecord(data) || typeof data.default_branch !== "string" || !data.default_branch) {
      throw createError("GitHub repository data is invalid", "DATA");
    }
    branch = data.default_branch;
  }
  if (typeof branch !== "string" || !branch || /[\r\n]/.test(branch)) {
    throw createError("repository branch is invalid", "ARG");
  }
  const tree = await call(
    `/repos/${repo.full}/git/trees/${encodeURIComponent(branch)}?recursive=1`
  );
  if (!isRecord(tree) || !Array.isArray(tree.tree)) {
    throw createError("GitHub tree data is invalid", "DATA");
  }
  if (tree.truncated !== undefined && typeof tree.truncated !== "boolean") {
    throw createError("GitHub tree data is invalid", "DATA");
  }
  const files = [];
  for (const entry of tree.tree) {
    if (!isRecord(entry) || typeof entry.type !== "string" || typeof entry.path !== "string" || !entry.path) {
      throw createError("GitHub tree data is invalid", "DATA");
    }
    if (entry.type !== "blob") continue;
    const size = entry.size === undefined || entry.size === null ? 0 : entry.size;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
      throw createError("GitHub tree data is invalid", "DATA");
    }
    files.push({ path: entry.path, size });
  }
  return { files, truncated: tree.truncated === true };
}

// Without the GH_TOKEN secret the built-in token cannot list the account's
// repositories, but it can read the public ones. Measure those, so a missing
// secret narrows the check to public repositories instead of stopping it.
export async function publicRepos(owner, call = api) {
  if (typeof owner !== "string" || !/^[A-Za-z0-9_.-]+$/.test(owner) || owner.length > 100) {
    throw createError("repository owner is invalid", "ARG");
  }
  const repos = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await call(
      `/users/${owner}/repos?per_page=100&type=owner&sort=pushed&page=${page}`
    );
    if (!Array.isArray(batch)) {
      throw createError("GitHub public repository list is not a list", "DATA");
    }
    for (const repo of batch) {
      if (!isRecord(repo) || !isValidRepoName(repo.full_name)) {
        throw createError("GitHub repository data is invalid", "DATA");
      }
      repos.push({ full: repo.full_name });
    }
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
      `Could not list the public repositories of ${safeMessage(owner, 80)} (${safeMessage(
        describeError(error),
        200
      )}). Measuring this repository only.`
    );
    return listRepos();
  }
}

// --- the issue that starts the work ---------------------------------------

function safePath(value, limit = 300) {
  let text = redact(String(value ?? ""));
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ");
  text = text
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "'")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > limit) text = text.slice(0, Math.max(0, limit - 3)).trimEnd() + "...";
  return text;
}

export function issueBody(repo, result, now = new Date()) {
  if (!isRecord(repo) || !isValidRepoName(repo.full)) {
    throw createError("repository data is invalid", "ARG");
  }
  if (!isRecord(result) || !Array.isArray(result.over) || !Array.isArray(result.largest)) {
    throw createError("result data is invalid", "ARG");
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw createError("invalid time for issue body", "ARG");
  }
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
    `Workflows: ${comma(result.workflows)} (limit ${LIMITS.workflows})`,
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
    ...result.largest.map((file) => `| \`${safePath(file?.path)}\` | ${comma(file?.kb)} |`),
    "",
    "How to compress, in this order:",
    "",
    "1. Move a check that is copied into this repository to `KingVacua/pre-push-audit`.",
    "2. Delete the part of the largest file that nothing imports, or split it along its seams.",
    "3. Add a generated file to `.gitignore`, or build it in CI instead of committing it.",
    "4. Merge two workflows that run the same steps.",
    "",
    "This issue is the trigger. Close it when every number is under its limit.",
    "The check edits this body on its next weekly run. It reopens this issue only",
    "when it is closed and a limit is crossed again.",
    "",
  ];
  return lines.join("\n");
}

async function findIssue(repo, title, state, call) {
  for (let page = 1; page <= 10; page++) {
    const list = await call(
      `/repos/${repo.full}/issues?state=${state}&per_page=100&page=${page}`
    );
    if (!Array.isArray(list)) throw createError("GitHub issue list is invalid", "DATA");
    for (const issue of list) {
      if (
        !isRecord(issue) ||
        typeof issue.title !== "string" ||
        !Number.isInteger(issue.number) ||
        issue.number <= 0
      ) {
        throw createError("GitHub issue list is invalid", "DATA");
      }
      if (issue.body !== undefined && issue.body !== null && typeof issue.body !== "string") {
        throw createError("GitHub issue data is invalid", "DATA");
      }
      if (issue.pull_request) continue;
      if (issue.title === title) return { issue, capped: false };
    }
    if (list.length < 100) return { issue: null, capped: false };
    if (page === 10) return { issue: null, capped: true };
  }
  return { issue: null, capped: true };
}

// Opens one issue in the repository, updates the open one, or reopens the
// closed one when a limit is crossed again.
// Returns "opened", "reopened", "updated", "current", "not triggered: ..." or
// "failed: <reason>". `call` is the API function; a test passes a fake one.
export async function trigger(repo, result, now = new Date(), call = api) {
  if (!isRecord(repo) || !isValidRepoName(repo.full)) return "failed: invalid repository name";
  if (!isRecord(result) || !Array.isArray(result.over)) return "failed: invalid result";
  if (!result.over.length) return "not triggered: no limit crossed";
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return "failed: invalid time";

  const title = `Compression needed: ${repo.full}`;
  const body = issueBody(repo, result, now);

  try {
    const open = await findIssue(repo, title, "open", call);
    if (open.capped) return "failed: open issue list is too large to check safely";
    if (open.issue) {
      if ((open.issue.body || "").trim() === body.trim()) return "current";
      await call(`/repos/${repo.full}/issues/${open.issue.number}`, {
        method: "PATCH",
        body: JSON.stringify({ body }),
      });
      return "updated";
    }

    const closed = await findIssue(repo, title, "closed", call);
    if (closed.capped) return "failed: closed issue list is too large to check safely";
    if (closed.issue) {
      await call(`/repos/${repo.full}/issues/${closed.issue.number}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "open", body }),
      });
      return "reopened";
    }

    await call(`/repos/${repo.full}/issues`, {
      method: "POST",
      body: JSON.stringify({ title, body }),
    });
    return "opened";
  } catch (error) {
    return `failed: ${safeMessage(describeError(error), 300)}`;
  }
}

// --- the scan and the report ----------------------------------------------

// Reads every repository. A rate limit stops the loop, because every later
// call would fail the same way. The report still shows what was read.
export async function scan(repos, call = api) {
  if (!Array.isArray(repos)) throw createError("repository list is invalid", "ARG");
  const rows = [];
  let stopped = false;

  for (const repo of repos) {
    if (!isRecord(repo) || !isValidRepoName(repo.full)) {
      throw createError("repository list is invalid", "DATA");
    }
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
    if (typeof repo.error === "string" && repo.error) {
      rows.push({
        repo,
        error: safeMessage(repo.error),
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
      const message = describeError(error);
      rows.push({
        repo,
        error: message,
        dataError: error && error.code === "DATA",
        files: 0,
        sizeKb: 0,
        largest: [],
        workflows: 0,
        over: [],
        trigger: "-",
      });
      if (error && (error.code === "RATE_LIMIT" || /rate limit/i.test(message))) stopped = true;
    }
  }

  return rows;
}

function comma(value) {
  return String(value).replace(/\B(?=(?:\d{3})+(?!\d))/g, ",");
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
    if (!row || !row.error) continue;
    const reason = safeMessage(row.error, 300);
    const group = groups.get(reason) || [];
    group.push(safeMessage(row.repo?.full || "unknown", 120));
    groups.set(reason, group);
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
    const state = typeof row?.trigger === "string" ? row.trigger : "";
    const repo = safeMessage(row?.repo?.full || "unknown", 120);
    if (state.startsWith("failed:")) {
      out.push({
        title: `Compression trigger failed for ${repo}`,
        message: safeMessage(state.slice("failed:".length).trim(), 300),
      });
    } else if (state.startsWith("not triggered:")) {
      out.push({
        title: `Compression trigger skipped for ${repo}`,
        message: safeMessage(state.slice("not triggered:".length).trim(), 300),
      });
    }
  }
  return out;
}

function limitLine(item) {
  if (!isRecord(item)) return "- invalid limit item";
  const unit = item.unit ? ` ${safeMessage(item.unit, 20)}` : "";
  const where = item.path ? ` (${safePath(item.path)})` : "";
  return `- ${safeMessage(item.metric, 60)}: ${comma(item.value)}${unit}${where}, limit ${comma(
    item.limit
  )}${unit}`;
}

function table(head, rows) {
  return [
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

export function renderReport(rows, read, triggers, now = new Date()) {
  if (!Array.isArray(rows)) throw createError("report rows are invalid", "ARG");
  if (!Array.isArray(triggers)) throw createError("report triggers are invalid", "ARG");
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw createError("invalid report time", "ARG");
  }
  const total = (key) => rows.reduce((sum, row) => sum + (row[key] || 0), 0);
  const over = rows.filter((row) => !row.error && Array.isArray(row.over) && row.over.length);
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
        mdCell(row?.repo?.full, 120),
        row.error ? "read failed" : mdCell(row.files, 40),
        row.error ? "-" : mdCell(row.sizeKb, 40),
        row.error || !Array.isArray(row.largest) || !row.largest.length
          ? "-"
          : mdCell(row.largest[0]?.kb, 40),
        row.error ? "-" : mdCell(row.workflows, 40),
        row.error
          ? mdCell(row.error, 300)
          : Array.isArray(row.over) && row.over.length
            ? mdCell(row.over.map((item) => item?.metric).join(", "), 200)
            : "none",
        mdCell(row.trigger, 200),
      ])
    ),
    ""
  );

  lines.push(`#### Compression triggers: ${triggers.length}`);
  if (triggers.length) {
    for (const line of triggers) lines.push(`- ${mdCell(line, 300)}`);
  } else {
    lines.push("None.");
  }

  if (over.length) {
    lines.push("", "#### What crossed a limit");
    for (const row of over) {
      const largest = Array.isArray(row.largest) ? row.largest[0] : null;
      lines.push(
        `- ${mdCell(row.repo.full, 120)}: ${mdCell(
          row.over.map((item) => item?.metric).join(", "),
          160
        )}` +
          (largest ? `; largest file \`${safePath(largest.path)}\` (${mdCell(largest.kb, 40)} KB)` : "")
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

  if (rows.some((row) => row?.truncated)) {
    lines.push("A file list came back cut short, so its numbers are the lowest possible.");
  }

  return lines.join("\n") + "\n";
}

export async function run(now = new Date(), deps = {}) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw createError("invalid run time", "ARG");
  }
  const overrides = isRecord(deps) ? deps : {};
  const d = {
    reposToRead,
    scan: (repos) => scan(repos),
    trigger: (repo, row) => trigger(repo, row, now),
    appendSummary: async (text) => {
      if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
      }
    },
    writeFile: writeFileAtomic,
    log: (line) => console.log(line),
    ...overrides,
  };

  const repos = await d.reposToRead();
  if (!Array.isArray(repos)) throw createError("repository list is invalid", "DATA");
  const rows = await d.scan(repos);
  if (!Array.isArray(rows)) throw createError("report rows are invalid", "DATA");
  const read = rows.filter((row) => !row.error).length;
  const over = rows.filter((row) => !row.error && Array.isArray(row.over) && row.over.length);
  const triggers = [];
  const faults = [];
  if (rows.some((row) => row?.dataError)) {
    const first = rows.find((row) => row?.dataError);
    faults.push(
      `${rows.filter((row) => row?.dataError).length} repository read(s) failed because GitHub API data was invalid: ${
        first.error
      }`
    );
  }

  // A trigger writes an issue, so it needs the token that sees every
  // repository. The built-in token sees only this one.
  if (over.length && mode === "account") {
    for (const row of over.slice(0, MAX_TRIGGERS)) {
      row.trigger = await d.trigger(row.repo, row);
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
  d.log(text);
  try {
    await d.appendSummary(text);
  } catch {
    faults.push("step summary could not be written");
  }

  try {
    await d.writeFile("reports/complexity.md", text);
    await d.writeFile(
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
    d.log("Wrote reports/complexity.md and reports/complexity.json");
  } catch (error) {
    faults.push(describeError(error));
  }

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

  if (faults.length) throw createError(faults[0], "FAILED");
}

async function main() {
  if (process.argv.length > 2) throw createError("complexity job takes no arguments", "ARG");
  await run();
}

// Only a direct run scans. A test may import the functions above.
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    console.error(`Error: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
