// Reads repository data from the GitHub API. No dependencies.
// The built-in workflow token sees only the repository that runs this job.
// A personal token in the GH_TOKEN secret sees every repository of the account.

import {
  MAX_API_BYTES,
  MAX_JSON_BYTES,
  createError,
  fetchJsonResponse,
  isRecord,
  isValidGithubUrl,
  isValidRepoName,
  oneLine,
  readJsonResponse,
  redact,
  safeMessage,
  validateRepoName,
} from "./safe.mjs";
import { validateKnownFailures } from "./state.mjs";

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
// Names the token group without showing the token itself.
export const tokenSource = process.env.GH_TOKEN
  ? "GH_TOKEN secret"
  : process.env.GITHUB_TOKEN
    ? "built-in token"
    : "no token";
export const thisRepository = process.env.GITHUB_REPOSITORY || "";

// "account": a personal token is set, so all repositories are read.
// "single": only the built-in token is set, so only this repository is read.
export const mode = process.env.GH_TOKEN ? "account" : "single";

// Optional comma-separated list, for example REPOS="owner/one,owner/two".
export const only = (process.env.REPOS || "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

function expectArray(value, label) {
  if (!Array.isArray(value)) {
    throw createError(`GitHub API ${label} is not a list`, "DATA");
  }
  return value;
}

function expectRecord(value, label) {
  if (!isRecord(value)) throw createError(`GitHub API ${label} is invalid`, "DATA");
  return value;
}

async function request(path, options = {}) {
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096 || /[\r\n]/.test(path)) {
    throw createError("GitHub API path is invalid", "ARG");
  }
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "automations",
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
    throw createError(
      `${path} -> ${status}${statusText ? " " + statusText : ""} [${tokenSource}]`,
      "HTTP"
    );
  }

  return readJsonResponse(res, MAX_API_BYTES);
}

function pickRepo(repo) {
  if (!isRecord(repo) || !isValidRepoName(repo.full_name)) {
    throw createError("GitHub API repository data is invalid", "DATA");
  }
  if (repo.pushed_at !== undefined && repo.pushed_at !== null && typeof repo.pushed_at !== "string") {
    throw createError("GitHub API repository data is invalid", "DATA");
  }
  if (typeof repo.archived !== "boolean" || typeof repo.private !== "boolean") {
    throw createError("GitHub API repository data is invalid", "DATA");
  }
  return {
    full: repo.full_name,
    pushedAt: repo.pushed_at ?? null,
    archived: repo.archived,
    private: repo.private,
  };
}

export async function listRepos() {
  if (only.length) {
    const seen = new Set();
    for (const full of only) {
      validateRepoName(full);
      const key = full.toLowerCase();
      if (seen.has(key)) throw createError("duplicate repository in REPOS", "ARG");
      seen.add(key);
    }
    const repos = [];
    for (const full of only) {
      try {
        const repo = await request(`/repos/${full}`);
        repos.push(pickRepo(repo));
      } catch (error) {
        if (error && (error.code === "DATA" || error.code === "ARG")) throw error;
        repos.push({ full, error: safeMessage(error?.message || "request failed") });
      }
    }
    return repos;
  }

  if (mode === "account") {
    const repos = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await request(
        `/user/repos?per_page=100&affiliation=owner&sort=pushed&page=${page}`
      );
      expectArray(batch, "repository list");
      for (const repo of batch) repos.push(pickRepo(repo));
      if (batch.length < 100) break;
    }
    return repos;
  }

  if (!thisRepository) {
    throw createError("No repository to read. Set the GH_TOKEN secret.", "ARG");
  }
  validateRepoName(thisRepository);
  return [pickRepo(await request(`/repos/${thisRepository}`))];
}

// The list of failures that were already reported lives in one issue.
const STATE_TITLE = "Known broken runs";

function parseKnownIssue(issue) {
  const number = issue.number;
  if (issue.body !== undefined && issue.body !== null && typeof issue.body !== "string") {
    throw createError("Known state issue body is not text", "DATA");
  }
  const body = issue.body || "";
  if (Buffer.byteLength(body, "utf8") > MAX_JSON_BYTES) {
    throw createError("Known state issue body is too large", "DATA");
  }
  const block = body.match(/```json\s*([\s\S]*?)```/);
  if (!block) throw createError("Known state is corrupt: missing JSON block", "DATA");
  let parsed;
  try {
    parsed = JSON.parse(block[1]);
  } catch {
    throw createError("Known state is corrupt: invalid JSON", "DATA");
  }
  if (!isRecord(parsed)) throw createError("Known state is corrupt: not a JSON object", "DATA");
  if (!isRecord(parsed.failures)) {
    throw createError("Known state is corrupt: failures must be an object", "DATA");
  }
  try {
    validateKnownFailures(parsed.failures);
  } catch (error) {
    throw createError(`Known state is corrupt: ${safeMessage(error?.message || "invalid")}`, "DATA");
  }
  return {
    number,
    failures: parsed.failures,
    closed: issue.state === "closed",
  };
}

export async function readKnown() {
  if (!thisRepository) {
    throw createError("No repository to read the known list from.", "ARG");
  }
  validateRepoName(thisRepository);
  let openIssue = null;
  let closedIssue = null;
  let lastFull = false;
  for (let page = 1; page <= 10; page++) {
    const issues = await request(
      `/repos/${thisRepository}/issues?state=all&per_page=100&page=${page}`
    );
    expectArray(issues, "issue list");
    for (const issue of issues) {
      expectRecord(issue, "issue list item");
      if (
        typeof issue.title !== "string" ||
        !Number.isInteger(issue.number) ||
        issue.number <= 0 ||
        typeof issue.state !== "string"
      ) {
        throw createError("GitHub API issue list is invalid", "DATA");
      }
      if (issue.title !== STATE_TITLE) continue;
      if (issue.state === "open" && !openIssue) openIssue = issue;
      if (issue.state === "closed" && !closedIssue) closedIssue = issue;
    }
    lastFull = issues.length === 100;
    if (openIssue || issues.length < 100) break;
  }
  if (!openIssue && !closedIssue && lastFull) {
    throw createError("GitHub issue list is too large to check safely", "DATA");
  }
  const issue = openIssue || closedIssue;
  if (!issue) return { number: null, failures: {}, closed: false };
  return parseKnownIssue(issue);
}

export async function saveKnown(number, failures, options = {}) {
  if (!thisRepository) {
    throw createError("No repository to save the known list in.", "ARG");
  }
  validateRepoName(thisRepository);
  if (number !== null && number !== undefined && (!Number.isInteger(number) || number <= 0)) {
    throw createError("Known state issue number is invalid", "ARG");
  }
  try {
    validateKnownFailures(failures);
  } catch (error) {
    throw createError(`Known state failures are invalid: ${safeMessage(error?.message || "invalid")}`, "DATA");
  }
  if (!isRecord(options) || (options.reopen !== undefined && typeof options.reopen !== "boolean")) {
    throw createError("Known state save options are invalid", "ARG");
  }
  const reopen = options.reopen === true;

  const safeJson = JSON.stringify({ failures }, null, 2).replace(/`/g, "\\u0060");
  const body = [
    "The hourly check keeps the list of broken runs it already reported here.",
    "A check turns red only when a failure is not in this list.",
    "",
    "```json",
    safeJson,
    "```",
    "",
    `Last update: ${new Date().toISOString()}`,
  ].join("\n");
  if (Buffer.byteLength(body, "utf8") > MAX_JSON_BYTES) {
    throw createError("Known state is too large to save", "DATA");
  }

  if (number) {
    const payload = { body };
    if (reopen) payload.state = "open";
    await request(`/repos/${thisRepository}/issues/${number}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  } else {
    await request(`/repos/${thisRepository}/issues`, {
      method: "POST",
      body: JSON.stringify({ title: STATE_TITLE, body }),
    });
  }
}

function validRunUrl(value) {
  if (!isValidGithubUrl(value)) {
    throw createError("GitHub API run URL is invalid", "DATA");
  }
  return value;
}

// Reads one repository for the window that starts at `since`.
export async function readRepo(repo, since) {
  if (!isRecord(repo) || !isValidRepoName(repo.full)) {
    throw createError("Repository data is invalid", "ARG");
  }
  if (
    repo.pushedAt !== undefined &&
    repo.pushedAt !== null &&
    typeof repo.pushedAt !== "string"
  ) {
    throw createError("Repository data is invalid", "ARG");
  }
  if (!(since instanceof Date) || Number.isNaN(since.getTime())) {
    throw createError("Repository window time is invalid", "ARG");
  }
  const sinceIso = since.toISOString();
  const base = `/repos/${repo.full}`;

  const [issues, pulls, closed, runs, commits] = await Promise.all([
    request(`${base}/issues?state=open&per_page=100&sort=created&direction=desc`),
    request(`${base}/pulls?state=open&per_page=100`),
    request(`${base}/pulls?state=closed&per_page=50&sort=updated&direction=desc`),
    request(`${base}/actions/runs?per_page=100`),
    request(`${base}/commits?since=${sinceIso}&per_page=100`),
  ]);

  expectArray(issues, "issues data");
  for (const issue of issues) {
    if (!isRecord(issue) || typeof issue.created_at !== "string") {
      throw createError("GitHub API issues data is invalid", "DATA");
    }
    if (
      issue.pull_request !== undefined &&
      issue.pull_request !== null &&
      !isRecord(issue.pull_request)
    ) {
      throw createError("GitHub API issues data is invalid", "DATA");
    }
  }
  expectArray(pulls, "pulls data");
  for (const pull of pulls) expectRecord(pull, "pulls data item");
  expectArray(closed, "closed pulls data");
  for (const pull of closed) {
    expectRecord(pull, "closed pulls data item");
    if (pull.merged_at !== undefined && pull.merged_at !== null && typeof pull.merged_at !== "string") {
      throw createError("GitHub API closed pulls data is invalid", "DATA");
    }
  }
  expectRecord(runs, "runs data");
  if (!Array.isArray(runs.workflow_runs)) {
    throw createError("GitHub API runs data is invalid", "DATA");
  }
  for (const run of runs.workflow_runs) {
    if (
      !isRecord(run) ||
      typeof run.created_at !== "string" ||
      typeof run.name !== "string" ||
      (run.conclusion !== undefined && run.conclusion !== null && typeof run.conclusion !== "string")
    ) {
      throw createError("GitHub API runs data is invalid", "DATA");
    }
    validRunUrl(run.html_url);
  }
  expectArray(commits, "commits data");
  for (const commit of commits) expectRecord(commit, "commits data item");

  const openIssues = issues.filter((issue) => !issue.pull_request);
  const runsInWindow = runs.workflow_runs.filter((run) => run.created_at >= sinceIso);

  return {
    full: repo.full,
    pushedAt: repo.pushedAt ?? null,
    openIssues: openIssues.length,
    openPulls: pulls.length,
    issuesOpened: openIssues.filter((issue) => issue.created_at >= sinceIso).length,
    commits: commits.length,
    mergedPulls: closed.filter((pull) => pull.merged_at && pull.merged_at >= sinceIso).length,
    failedRuns: runsInWindow
      .filter((run) => run.conclusion === "failure")
      .map((run) => ({ name: oneLine(redact(run.name), 500), url: run.html_url })),
    // A list that reached 100 is cut short by the API.
    capped: openIssues.length === 100 || commits.length === 100,
  };
}
