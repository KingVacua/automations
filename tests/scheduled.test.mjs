import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { runCli, oneErrorLine, tempDir } from "./helpers.mjs";

const API = "https://api.github.com";
const NOW_ISO = () => new Date(Date.now() - 60_000).toISOString();

function repoFixture(name) {
  return {
    full_name: name,
    pushed_at: "2026-12-19T08:00:00Z",
    archived: false,
    private: false,
  };
}

function stateBody(failures) {
  return ["Known broken runs", "", "```json", JSON.stringify({ failures }), "```"].join("\n");
}

function knownFailure(url, name = "CI") {
  return {
    repo: "o/r",
    name,
    firstSeen: "2026-12-18T12:00:00.000Z",
  };
}

function readRepoRoutes(repo, overrides = {}) {
  const base = `${API}/repos/${repo}`;
  return [
    {
      method: "GET",
      url: `${base}/issues?state=open&per_page=100&sort=created&direction=desc`,
      response: overrides.issues || { status: 200, json: [] },
    },
    {
      method: "GET",
      url: `${base}/pulls?state=open&per_page=100`,
      response: overrides.pulls || { status: 200, json: [] },
    },
    {
      method: "GET",
      url: `${base}/pulls?state=closed&per_page=50&sort=updated&direction=desc`,
      response: overrides.closed || { status: 200, json: [] },
    },
    {
      method: "GET",
      url: `${base}/actions/runs?per_page=100`,
      response: overrides.runs || { status: 200, json: { workflow_runs: [] } },
    },
    {
      method: "GET",
      prefix: true,
      url: `${base}/commits?since=`,
      response: overrides.commits || { status: 200, json: [] },
    },
  ];
}

function singleRoutes(opts = {}) {
  const repo = opts.repo || "o/r";
  const self = opts.self || repo;
  return [
    {
      method: "GET",
      url: `${API}/repos/${repo}`,
      response: { status: 200, json: repoFixture(repo) },
    },
    ...readRepoRoutes(repo, opts),
    {
      method: "GET",
      prefix: true,
      url: `${API}/repos/${self}/issues?state=all&per_page=100`,
      response: opts.known || { status: 200, json: [] },
    },
    {
      method: "PATCH",
      url: `${API}/repos/${self}/issues/7`,
      response: { status: 200, json: { number: 7 } },
    },
    {
      method: "POST",
      url: `${API}/repos/${self}/issues`,
      response: { status: 201, json: { number: 99 } },
    },
  ];
}

function singleEnv(extra = {}) {
  return {
    GITHUB_REPOSITORY: "o/r",
    ...extra,
  };
}

test("scheduled-job refuses unknown tasks, extra args and flags plainly", () => {
  for (const args of [["bogus"], ["check", "--bad"], ["digest", "extra"], ["--help"]]) {
    const result = runCli("scheduled-job.mjs", args, { env: singleEnv() });
    assert.notEqual(result.status, 0, args.join(" "));
    assert.ok(oneErrorLine(result.stderr), `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.calls.length, 0);
  }
});

test("scheduled-job refuses missing, corrupt, wrong-type and oversized state plainly", () => {
  const cases = [
    { body: "no json block", label: "missing block" },
    { body: "```json\n{\n```", label: "corrupt json" },
    { body: "```json\n[]\n```", label: "wrong root type" },
    { body: "```json\n{\"failures\":[]}\n```", label: "wrong failures type" },
    { body: "```json\n" + "x".repeat(1_100_000) + "\n```", label: "oversized state" },
  ];
  for (const item of cases) {
    const scenario = {
      routes: singleRoutes({
        known: {
          status: 200,
          json: [{ number: 7, title: "Known broken runs", state: "open", body: item.body }],
        },
      }),
    };
    const result = runCli("scheduled-job.mjs", ["check"], {
      env: singleEnv(),
      scenario,
    });
    assert.notEqual(result.status, 0, item.label);
    assert.ok(oneErrorLine(result.stderr), `${item.label}: ${result.stderr}`);
    assert.ok(!/at\s+\/|at\s+file:/m.test(result.stderr), item.label);
    assert.ok(!result.calls.some((call) => call.method === "POST" || call.method === "PATCH"), item.label);
  }
});

test("scheduled-job reports one bad repository and still reports the others", () => {
  const routes = [
    {
      method: "GET",
      prefix: true,
      url: `${API}/user/repos?`,
      response: {
        status: 200,
        json: [repoFixture("o/a"), repoFixture("o/b")],
      },
    },
    ...readRepoRoutes("o/a", {
      issues: { status: 500, statusText: "boom" },
    }),
    ...readRepoRoutes("o/b"),
    {
      method: "GET",
      prefix: true,
      url: `${API}/repos/o/r/issues?state=all&per_page=100`,
      response: { status: 200, json: [] },
    },
    {
      method: "GET",
      url: `${API}/repos/o/a`,
      response: { status: 200, json: repoFixture("o/a") },
    },
    {
      method: "GET",
      url: `${API}/repos/o/b`,
      response: { status: 200, json: repoFixture("o/b") },
    },
    {
      method: "PATCH",
      url: `${API}/repos/o/r/issues/7`,
      response: { status: 200, json: {} },
    },
    {
      method: "POST",
      url: `${API}/repos/o/r/issues`,
      response: { status: 201, json: { number: 99 } },
    },
  ];
  const result = runCli("scheduled-job.mjs", ["check"], {
    env: singleEnv({ GH_TOKEN: "token" }),
    scenario: { routes },
  });
  assert.notEqual(result.status, 0);
  assert.ok(oneErrorLine(result.stderr), result.stderr);
  assert.match(result.stdout, /o\/a/);
  assert.match(result.stdout, /o\/b/);
  assert.match(result.stdout, /500|failed/i);
  assert.ok(!result.stdout.includes("TypeError:"));
  assert.ok(!result.stdout.includes("    at "));
  assert.ok(!result.calls.some((call) => call.method === "POST" || call.method === "PATCH"));
});

test("scheduled-job does not open a second state issue when an open one exists and nothing changed", () => {
  const url = "https://github.com/o/r/actions/runs/1";
  const issue = {
    number: 7,
    title: "Known broken runs",
    state: "open",
    body: stateBody({ [url]: knownFailure(url) }),
  };
  const result = runCli("scheduled-job.mjs", ["check"], {
    env: singleEnv({ REPOS: "o/r", GITHUB_REPOSITORY: "o/self" }),
    scenario: {
      routes: singleRoutes({
        self: "o/self",
        known: { status: 200, json: [issue] },
        runs: {
          status: 200,
          json: {
            workflow_runs: [
              {
                name: "CI",
                html_url: url,
                created_at: NOW_ISO(),
                conclusion: "failure",
              },
            ],
          },
        },
      }),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.calls.some((call) => call.method === "POST" || call.method === "PATCH"));
});

test("scheduled-job does not reopen a closed state issue without a new reason", () => {
  const url = "https://github.com/o/r/actions/runs/1";
  const issue = {
    number: 7,
    title: "Known broken runs",
    state: "closed",
    body: stateBody({ [url]: knownFailure(url) }),
  };
  const result = runCli("scheduled-job.mjs", ["check"], {
    env: singleEnv({ REPOS: "o/r", GITHUB_REPOSITORY: "o/self" }),
    scenario: {
      routes: singleRoutes({
        self: "o/self",
        known: { status: 200, json: [issue] },
        runs: {
          status: 200,
          json: {
            workflow_runs: [
              {
                name: "CI",
                html_url: url,
                created_at: NOW_ISO(),
                conclusion: "failure",
              },
            ],
          },
        },
      }),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.calls.some((call) => call.method === "POST" || call.method === "PATCH"));
});

test("scheduled-job reopens a closed state issue on a real new failure", () => {
  const oldUrl = "https://github.com/o/r/actions/runs/1";
  const newUrl = "https://github.com/o/r/actions/runs/2";
  const issue = {
    number: 7,
    title: "Known broken runs",
    state: "closed",
    body: stateBody({ [oldUrl]: knownFailure(oldUrl) }),
  };
  const result = runCli("scheduled-job.mjs", ["check"], {
    env: singleEnv({ REPOS: "o/r", GITHUB_REPOSITORY: "o/self" }),
    scenario: {
      routes: singleRoutes({
        self: "o/self",
        known: { status: 200, json: [issue] },
        runs: {
          status: 200,
          json: {
            workflow_runs: [
              {
                name: "CI",
                html_url: newUrl,
                created_at: NOW_ISO(),
                conclusion: "failure",
              },
            ],
          },
        },
      }),
    },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(!/at\s+\/|at\s+file:/m.test(result.stderr), result.stderr);
  const patch = result.calls.find((call) => call.method === "PATCH");
  assert.ok(patch, "expected a PATCH for the closed state issue");
  const payload = JSON.parse(patch.body);
  assert.equal(payload.state, "open");
  assert.ok(!result.calls.some((call) => call.method === "POST"));
});

test("scheduled-job reports a corrupt API response plainly and keeps others visible", () => {
  const result = runCli("scheduled-job.mjs", ["check"], {
    env: singleEnv(),
    scenario: {
      routes: singleRoutes({
        issues: { status: 200, body: "{not json" },
      }),
    },
  });
  assert.notEqual(result.status, 0);
  assert.ok(oneErrorLine(result.stderr), result.stderr);
  assert.match(result.stdout, /o\/r/);
  assert.ok(!result.stdout.includes("SyntaxError:"));
  assert.ok(!result.stderr.includes("SyntaxError:"));
});

test("scheduled-job digest writes atomically and keeps old output on a failed write", () => {
  const dir = tempDir("digest-test-");
  const reportDir = path.join(dir, "reports");
  const target = path.join(reportDir, "digest.md");
  mkdirSync(target, { recursive: true });
  const marker = path.join(target, "keep");
  writeFileSync(marker, "old", "utf8");
  const result = runCli("scheduled-job.mjs", ["digest"], {
    cwd: dir,
    env: singleEnv({ GITHUB_TOKEN: "token" }),
    scenario: { routes: singleRoutes() },
  });
  assert.notEqual(result.status, 0);
  assert.ok(oneErrorLine(result.stderr), result.stderr);
  assert.ok(existsSync(marker), "old output was removed");
  assert.ok(!result.stderr.includes(target), "stderr printed a path");
  assert.ok(!result.stderr.includes(dir), "stderr printed a path");
  assert.ok(!/EISDIR|ENOTDIR|EEXIST/.test(result.stderr), result.stderr);
});

test("scheduled-job digest fails with one plain line when its token is missing", () => {
  const dir = tempDir("digest-no-token-");
  const result = runCli("scheduled-job.mjs", ["digest"], {
    cwd: dir,
    env: singleEnv(),
    scenario: { routes: singleRoutes() },
  });
  assert.notEqual(result.status, 0);
  assert.ok(oneErrorLine(result.stderr), result.stderr);
  assert.match(result.stderr, /token is missing/i);
  assert.equal(result.calls.length, 0);
  assert.ok(!existsSync(path.join(dir, "reports", "digest.md")));
});

test("scheduled-job digest writes the report and exits 0 with a stubbed client", () => {
  const dir = tempDir("digest-ok-");
  const result = runCli("scheduled-job.mjs", ["digest"], {
    cwd: dir,
    env: singleEnv({ GITHUB_TOKEN: "token" }),
    scenario: { routes: singleRoutes() },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(existsSync(path.join(dir, "reports", "digest.md")));
});
