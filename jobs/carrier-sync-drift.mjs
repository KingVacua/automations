#!/usr/bin/env node
// Writes the weekly carrier sync drift report and updates exactly one issue.
//
// The rows come from scripts/carrier_sync_guard.py --drift-report --dry-run in
// KingVacua/pre-push-audit at a pinned commit. This job writes one report table
// to the run summary, opens or updates the single issue titled
// "Carrier sync drift report", and never comments on any issue. A repository
// that could not be read stays in the table as unreadable with its reason, and
// the run still ends green.

import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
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

export const TITLE = "Carrier sync drift report";
export const MARKER = "<!-- carrier-sync-drift-report -->";
export const STATES = ["in sync", "behind", "missing file", "unreadable"];

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";

function currentToken() {
  return token;
}

export async function api(path, options = {}) {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096 || /[\r\n]/.test(path)) {
    throw createError("GitHub API path is invalid", "ARG");
  }
  const token = currentToken();
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "automations-carrier-sync-drift",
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
      throw createError("GitHub rate limit reached; the drift issue was not updated.", "RATE_LIMIT");
    }
    const statusText = safeMessage(res.statusText || "", 100);
    throw createError(`${path} -> ${status}${statusText ? " " + statusText : ""}`, "HTTP");
  }
  return readJsonResponse(res, MAX_API_BYTES);
}

export function normalizeRows(data) {
  const raw = Array.isArray(data) ? data : isRecord(data) ? data.repos : null;
  if (!Array.isArray(raw) || !raw.length) {
    throw createError("drift report has no repository rows", "DATA");
  }
  const rows = [];
  for (const item of raw) {
    if (!isRecord(item) || !isValidRepoName(item.repo)) {
      throw createError("drift report row has an invalid repository name", "DATA");
    }
    if (typeof item.state !== "string" || !STATES.includes(item.state)) {
      throw createError(
        `drift report row for ${safeMessage(item.repo, 120)} has an invalid state`,
        "DATA"
      );
    }
    if (
      item.first_problem !== undefined &&
      item.first_problem !== null &&
      typeof item.first_problem !== "string"
    ) {
      throw createError(
        `drift report row for ${safeMessage(item.repo, 120)} has an invalid first problem`,
        "DATA"
      );
    }
    rows.push({
      repo: item.repo,
      state: item.state,
      firstProblem: safeMessage(item.first_problem || "none", 400) || "none",
    });
  }
  return rows;
}

function table(rows) {
  return [
    "| Repo | Shared file state | First problem |",
    "| --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| \`${mdCell(row.repo, 120)}\` | ${mdCell(row.state, 40)} | ${mdCell(row.firstProblem, 400)} |`
    ),
  ].join("\n");
}

function countsLine(rows) {
  const counts = STATES.map(
    (state) => `${state}: ${rows.filter((row) => row.state === state).length}`
  );
  return counts.join(". ") + ".";
}

export function renderReport(rows, now = new Date()) {
  if (!Array.isArray(rows) || !rows.length) {
    throw createError("report rows are invalid", "ARG");
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw createError("invalid report time", "ARG");
  }
  return (
    [
      "# Carrier sync drift report",
      "",
      `${now.toISOString()} — ${rows.length} contract repositories, weekly read-only check.`,
      "",
      table(rows),
      "",
      countsLine(rows),
      "",
      "A repository that could not be read stays in the table as unreadable with the reason. It does not fail the run.",
    ].join("\n") + "\n"
  );
}

export function issueBody(rows, now = new Date()) {
  return [
    MARKER,
    "",
    renderReport(rows, now).trimEnd(),
    "",
    "This issue is opened or updated by the weekly `carrier sync drift` workflow in `KingVacua/automations`. It is the only issue that workflow writes.",
    "",
  ].join("\n");
}

export async function findIssue(title, call, repo) {
  if (typeof title !== "string" || !title) throw createError("issue title is invalid", "ARG");
  if (!isValidRepoName(repo)) throw createError("repository name is invalid", "ARG");
  let openIssue = null;
  let closedIssue = null;
  for (let page = 1; page <= 10; page++) {
    const list = await call(`/repos/${repo}/issues?state=all&per_page=100&page=${page}`);
    if (!Array.isArray(list)) throw createError("GitHub issue list is not a list", "DATA");
    for (const issue of list) {
      if (
        !isRecord(issue) ||
        typeof issue.title !== "string" ||
        !Number.isInteger(issue.number) ||
        issue.number <= 0
      ) {
        throw createError("GitHub issue list item is invalid", "DATA");
      }
      if (issue.pull_request) continue;
      if (issue.title !== title) continue;
      if (issue.state === "closed") {
        if (!closedIssue) closedIssue = issue;
      } else if (!openIssue) {
        openIssue = issue;
      }
    }
    if (openIssue || list.length < 100) return openIssue || closedIssue;
  }
  if (!openIssue && !closedIssue) {
    throw createError("GitHub issue list is too large to check safely", "DATA");
  }
  return openIssue || closedIssue;
}

// Opens the single report issue, updates the open one in place, or reopens the
// closed one. It never posts a comment and never creates a second issue.
export async function upsertIssue(
  rows,
  now = new Date(),
  call = api,
  repo = process.env.GITHUB_REPOSITORY || ""
) {
  if (!isArrayRows(rows)) throw createError("report rows are invalid", "ARG");
  if (!isValidRepoName(repo)) throw createError("repository name is invalid", "ARG");
  const body = issueBody(rows, now);
  const existing = await findIssue(TITLE, call, repo);
  if (existing) {
    await call(`/repos/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      body: JSON.stringify({ title: TITLE, body, state: "open" }),
    });
    return existing.state === "closed" ? "reopened" : "updated";
  }
  await call(`/repos/${repo}/issues`, {
    method: "POST",
    body: JSON.stringify({ title: TITLE, body }),
  });
  return "opened";
}

function isArrayRows(rows) {
  return (
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.every(
      (row) =>
        isRecord(row) &&
        isValidRepoName(row.repo) &&
        typeof row.state === "string" &&
        STATES.includes(row.state) &&
        typeof row.firstProblem === "string"
    )
  );
}

export function warning(title, message) {
  console.log(`::warning title=${escapeCommand(title)}::${escapeCommand(message)}`);
}

export async function run(inputPath = "reports/carrier-sync-drift.json", deps = {}) {
  if (typeof inputPath !== "string" || !inputPath) {
    throw createError("drift report path is invalid", "ARG");
  }
  const overrides = isRecord(deps) ? deps : {};
  const now = overrides.now instanceof Date ? overrides.now : new Date();
  const d = {
    readReport: async (file) => readFile(file, "utf8"),
    appendSummary: async (text) => {
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
    },
    writeFile: writeFileAtomic,
    upsert: (rows, at) => upsertIssue(rows, at),
    log: (line) => console.log(line),
    ...overrides,
  };

  let raw;
  try {
    raw = await d.readReport(inputPath);
  } catch {
    throw createError(`cannot read drift report ${safeMessage(inputPath, 200)}`, "IO");
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw createError("drift report is not valid JSON", "DATA");
  }
  const rows = normalizeRows(data);
  const text = renderReport(rows, now);
  d.log(text);
  try {
    await d.appendSummary(text);
  } catch {
    warning("Drift report not written", "The run summary could not be written.");
  }
  try {
    await d.writeFile("reports/carrier-sync-drift.md", text);
  } catch (error) {
    warning("Drift report file not written", describeError(error));
  }

  const unreadable = rows.filter((row) => row.state === "unreadable");
  if (unreadable.length) {
    warning(
      "Carrier sync drift unreadable repositories",
      `${unreadable.length} repository(ies) could not be read: ${unreadable
        .map((row) => row.repo)
        .join(", ")}`
    );
  }

  if (!currentToken()) {
    warning(
      "Drift issue not updated",
      "No token in GH_TOKEN or GITHUB_TOKEN; the single drift issue was not opened or updated."
    );
    return { rows, issue: "skipped: no token" };
  }
  try {
    const issue = await d.upsert(rows, now);
    d.log(`Carrier sync drift issue ${issue}.`);
    return { rows, issue };
  } catch (error) {
    warning("Drift issue not updated", describeError(error));
    return { rows, issue: `failed: ${describeError(error)}` };
  }
}

async function main() {
  if (process.argv.length > 3) throw createError("carrier sync drift job takes at most one argument", "ARG");
  await run(process.argv[2]);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    console.error(`Error: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
