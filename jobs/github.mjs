// Reads repository data from the GitHub API. No dependencies.
// The built-in workflow token sees only the repository that runs this job.
// A personal token in the GH_TOKEN secret sees every repository of the account.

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

async function request(path, options = {}) {
  const res = await fetch("https://api.github.com" + path, {
    method: options.method || "GET",
    body: options.body,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "automations",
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
    throw new Error(`${path} -> ${res.status} ${res.statusText} [${tokenSource}]`);
  }

  return res.json();
}

export async function listRepos() {
  if (only.length) {
    const repos = [];
    for (const full of only) {
      const repo = await request(`/repos/${full}`);
      repos.push(pick(repo));
    }
    return repos;
  }

  if (mode === "account") {
    const repos = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await request(
        `/user/repos?per_page=100&affiliation=owner&sort=pushed&page=${page}`
      );
      for (const repo of batch) repos.push(pick(repo));
      if (batch.length < 100) break;
    }
    return repos;
  }

  if (!thisRepository) {
    throw new Error("No repository to read. Set the GH_TOKEN secret.");
  }
  return [pick(await request(`/repos/${thisRepository}`))];
}

// The list of failures that were already reported lives in one issue.
const STATE_TITLE = "Known broken runs";

export async function readKnown() {
  if (!thisRepository) {
    throw new Error("No repository to read the known list from.");
  }
  const issues = await request(
    `/repos/${thisRepository}/issues?state=all&per_page=100`
  );
  const issue = issues.find((item) => item.title === STATE_TITLE);
  if (!issue) return { number: null, failures: {} };

  const block = (issue.body || "").match(/```json\s*([\s\S]*?)```/);
  if (!block) return { number: issue.number, failures: {} };

  try {
    return { number: issue.number, failures: JSON.parse(block[1]).failures || {} };
  } catch {
    return { number: issue.number, failures: {} };
  }
}

export async function saveKnown(number, failures) {
  if (!thisRepository) {
    throw new Error("No repository to save the known list in.");
  }
  const body = [
    "The hourly check keeps the list of broken runs it already reported here.",
    "A check turns red only when a failure is not in this list.",
    "",
    "```json",
    JSON.stringify({ failures }, null, 2),
    "```",
    "",
    `Last update: ${new Date().toISOString()}`,
  ].join("\n");

  if (number) {
    await request(`/repos/${thisRepository}/issues/${number}`, {
      method: "PATCH",
      body: JSON.stringify({ body }),
    });
  } else {
    await request(`/repos/${thisRepository}/issues`, {
      method: "POST",
      body: JSON.stringify({ title: STATE_TITLE, body }),
    });
  }
}

function pick(repo) {
  return {
    full: repo.full_name,
    pushedAt: repo.pushed_at,
    archived: repo.archived,
    private: repo.private,
  };
}

// Reads one repository for the window that starts at `since`.
export async function readRepo(repo, since) {
  const sinceIso = since.toISOString();

  const [issues, pulls, closed, runs, commits] = await Promise.all([
    request(`/repos/${repo.full}/issues?state=open&per_page=100&sort=created&direction=desc`),
    request(`/repos/${repo.full}/pulls?state=open&per_page=100`),
    request(`/repos/${repo.full}/pulls?state=closed&per_page=50&sort=updated&direction=desc`),
    request(`/repos/${repo.full}/actions/runs?per_page=100`),
    request(`/repos/${repo.full}/commits?since=${sinceIso}&per_page=100`),
  ]);

  const openIssues = issues.filter((issue) => !issue.pull_request);
  const runsInWindow = (runs.workflow_runs || []).filter(
    (run) => run.created_at >= sinceIso
  );

  return {
    full: repo.full,
    pushedAt: repo.pushedAt,
    openIssues: openIssues.length,
    openPulls: pulls.length,
    issuesOpened: openIssues.filter((issue) => issue.created_at >= sinceIso).length,
    commits: commits.length,
    mergedPulls: closed.filter(
      (pull) => pull.merged_at && pull.merged_at >= sinceIso
    ).length,
    failedRuns: runsInWindow
      .filter((run) => run.conclusion === "failure")
      .map((run) => ({ name: run.name, url: run.html_url })),
    // A list that reached 100 is cut short by the API.
    capped: openIssues.length === 100 || commits.length === 100,
  };
}
