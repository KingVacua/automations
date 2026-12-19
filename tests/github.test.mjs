import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { importFresh, installFetch, restoreFetch, withFetch } from "./helpers.mjs";

afterEach(() => restoreFetch());

const TOKEN = "ghp_SUPERSECRETTOKEN123456";

function singleEnv(extra = {}) {
  return {
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GITHUB_REPOSITORY: "o/r",
    REPOS: undefined,
    ...extra,
  };
}

async function githubWith(scenario, env = singleEnv()) {
  const mock = installFetch(scenario);
  const gh = await importFresh("jobs/github.mjs", env);
  return { gh, mock };
}

test("github refuses bad repository names and duplicates before any request", async () => {
  for (const value of ["bad name", "o/../x", "o/r/extra", "o//r", "/r"]) {
    await withFetch({ routes: [] }, async (mock) => {
      const gh = await importFresh("jobs/github.mjs", singleEnv({ REPOS: value }));
      await assert.rejects(() => gh.listRepos(), /repository|invalid/i);
      assert.equal(mock.calls.length, 0);
    });
  }
  await withFetch({ routes: [] }, async (mock) => {
    const gh = await importFresh("jobs/github.mjs", singleEnv({ REPOS: "o/r,o/r" }));
    await assert.rejects(() => gh.listRepos(), /duplicate/i);
    assert.equal(mock.calls.length, 0);
  });
});

test("github reports API failures plainly, with no token or stack text", async () => {
  const cases = [
    {
      name: "non-200",
      route: { response: { status: 500, statusText: `bad ${TOKEN}\nline2` } },
      pattern: /500|bad/i,
    },
    {
      name: "invalid reset header",
      route: {
        response: {
          status: 403,
          statusText: "rate limited",
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "bad" },
        },
      },
      pattern: /rate limit/i,
    },
    {
      name: "timeout",
      route: { response: { timeout: true } },
      pattern: /timed out/i,
    },
    {
      name: "network",
      route: { response: { networkError: "simulated network failure" } },
      pattern: /request failed/i,
    },
    {
      name: "invalid json",
      route: { response: { status: 200, body: `{"secret":"${TOKEN}"` } },
      pattern: /invalid JSON/i,
    },
    {
      name: "empty body",
      route: { response: { status: 200, body: "" } },
      pattern: /empty/i,
    },
    {
      name: "wrong type",
      route: { response: { status: 200, json: { not: "a list" } } },
      pattern: /list|invalid/i,
    },
    {
      name: "very large",
      route: { response: { status: 200, repeat: { char: "x", count: 5_000_000 } } },
      pattern: /too large/i,
    },
  ];

  for (const item of cases) {
    await withFetch(
      { routes: [{ method: "GET", url: "https://api.github.com/repos/o/r", ...item.route }] },
      async () => {
        const gh = await importFresh(
          "jobs/github.mjs",
          singleEnv({ GITHUB_TOKEN: TOKEN })
        );
        await assert.rejects(
          () => gh.listRepos(),
          (error) => {
            assert.match(error.message, item.pattern, item.name);
            assert.ok(!error.message.includes(TOKEN), `${item.name} leaked token`);
            assert.ok(!error.message.includes("\n"), `${item.name} had a newline`);
            assert.ok(!/TypeError:|SyntaxError:|RangeError:/.test(error.message), item.name);
            return true;
          }
        );
      }
    );
  }
});

function repoFixture(name = "o/r") {
  return {
    full_name: name,
    pushed_at: "2026-12-19T08:00:00Z",
    archived: false,
    private: false,
  };
}

test("github paginates repositories and stops at the page cap", async () => {
  const batch = Array.from({ length: 100 }, (_, index) => repoFixture(`o/r${index}`));
  await withFetch(
    {
      routes: [
        {
          method: "GET",
          prefix: true,
          url: "https://api.github.com/user/repos?",
          response: { status: 200, json: batch },
        },
      ],
    },
    async (mock) => {
      const gh = await importFresh(
        "jobs/github.mjs",
        singleEnv({ GH_TOKEN: "token", GITHUB_REPOSITORY: "o/r" })
      );
      const repos = await gh.listRepos();
      assert.equal(mock.calls.length, 10);
      assert.equal(repos.length, 1000);
    }
  );
});

test("github listRepos keeps good repositories when one only-list lookup fails", async () => {
  const scenario = {
    routes: [
      {
        method: "GET",
        url: "https://api.github.com/repos/o/good",
        response: { status: 200, json: repoFixture("o/good") },
      },
      {
        method: "GET",
        url: "https://api.github.com/repos/o/bad",
        response: { status: 404, statusText: "Not Found" },
      },
    ],
  };
  const { gh } = await githubWith(scenario, singleEnv({ REPOS: "o/good,o/bad" }));
  const repos = await gh.listRepos();
  assert.equal(repos.length, 2);
  assert.equal(repos[0].full, "o/good");
  assert.match(repos[1].error, /404/);
});

function stateBody(failures) {
  return [
    "The hourly check keeps the list of broken runs it already reported here.",
    "",
    "```json",
    JSON.stringify({ failures }, null, 2),
    "```",
  ].join("\n");
}

const FAILURES = {
  "https://github.com/o/r/actions/runs/1": {
    repo: "o/r",
    name: "CI",
    firstSeen: "2026-12-18T12:00:00.000Z",
  },
};

test("github readKnown finds the state issue after page one", async () => {
  const filler = Array.from({ length: 100 }, (_, index) => ({
    number: index + 1,
    title: `other ${index}`,
    state: "open",
    body: "",
  }));
  const issue = {
    number: 999,
    title: "Known broken runs",
    state: "open",
    body: stateBody(FAILURES),
  };
  const { gh } = await githubWith(
    {
      routes: [
        {
          method: "GET",
          prefix: true,
          url: "https://api.github.com/repos/o/r/issues?state=all",
          responses: [
            { status: 200, json: filler },
            { status: 200, json: [issue] },
          ],
        },
      ],
    },
    singleEnv()
  );
  const known = await gh.readKnown();
  assert.equal(known.number, 999);
  assert.deepEqual(known.failures, FAILURES);
});

test("github readKnown refuses corrupt and oversized state plainly", async () => {
  const issues = (body) => ({
    routes: [
      {
        method: "GET",
        prefix: true,
        url: "https://api.github.com/repos/o/r/issues?state=all",
        response: {
          status: 200,
          json: [{ number: 7, title: "Known broken runs", state: "open", body }],
        },
      },
    ],
  });
  for (const item of [
    { body: "no block here", pattern: /state|JSON|corrupt/i },
    { body: "```json\n{\n```", pattern: /state|JSON|corrupt/i },
    { body: "```json\n[]\n```", pattern: /state|object|corrupt/i },
    { body: "```json\n{\"failures\":[]}\n```", pattern: /state|object|corrupt/i },
    { body: 42, pattern: /state|body|text/i },
    { body: "```json\n" + "x".repeat(1_100_000) + "\n```", pattern: /state|large/i },
  ]) {
    const { gh } = await githubWith(issues(item.body), singleEnv());
    await assert.rejects(
      () => gh.readKnown(),
      (error) => {
        assert.match(error.message, item.pattern);
        assert.ok(!error.message.includes("\n"));
        return true;
      }
    );
  }
});

test("github readKnown refuses a wrong-type issue list", async () => {
  const { gh } = await githubWith(
    {
      routes: [
        {
          method: "GET",
          prefix: true,
          url: "https://api.github.com/repos/o/r/issues?state=all",
          response: { status: 200, json: { issues: [] } },
        },
      ],
    },
    singleEnv()
  );
  await assert.rejects(() => gh.readKnown(), /issue list|list|invalid/i);
});

test("github saveKnown writes safe JSON, escapes backticks, and reopens only when asked", async () => {
  const weird = {
    "https://github.com/o/r/actions/runs/2": {
      repo: "o/r",
      name: "bad ``` fence",
      firstSeen: "2026-12-19T00:00:00.000Z",
    },
  };
  const { mock, gh } = await githubWith(
    {
      routes: [
        {
          method: "PATCH",
          url: "https://api.github.com/repos/o/r/issues/5",
          response: { status: 200, json: { number: 5 } },
        },
        {
          method: "POST",
          url: "https://api.github.com/repos/o/r/issues",
          response: { status: 201, json: { number: 6 } },
        },
      ],
    },
    singleEnv()
  );
  await gh.saveKnown(5, weird);
  assert.equal(mock.calls.length, 1);
  const payload = JSON.parse(mock.calls[0].body);
  const block = payload.body.match(/```json\s*([\s\S]*?)```/);
  assert.ok(block, "fenced JSON block missing");
  assert.deepEqual(JSON.parse(block[1]).failures, weird);
  assert.ok(!payload.body.includes("``` fence"));
  assert.equal(payload.state, undefined);

  await gh.saveKnown(5, FAILURES, { reopen: true });
  const reopened = JSON.parse(mock.calls[1].body);
  assert.equal(reopened.state, "open");

  await gh.saveKnown(null, FAILURES);
  const created = JSON.parse(mock.calls[2].body);
  assert.match(created.title, /Known broken runs/);
});

test("github readRepo validates responses and counts a valid repository", async () => {
  const goodScenario = {
    routes: [
      {
        method: "GET",
        url: "https://api.github.com/repos/o/r/issues?state=open&per_page=100&sort=created&direction=desc",
        response: {
          status: 200,
          json: [
            { created_at: "2026-12-19T08:10:00Z", pull_request: undefined },
            { created_at: "2026-12-19T08:10:00Z", pull_request: { url: "x" } },
            { created_at: "2026-12-01T08:10:00Z" },
          ],
        },
      },
      {
        method: "GET",
        url: "https://api.github.com/repos/o/r/pulls?state=open&per_page=100",
        response: { status: 200, json: [{}, {}] },
      },
      {
        method: "GET",
        url: "https://api.github.com/repos/o/r/pulls?state=closed&per_page=50&sort=updated&direction=desc",
        response: {
          status: 200,
          json: [
            { merged_at: "2026-12-19T08:20:00Z" },
            { merged_at: null },
            { merged_at: "2026-12-01T08:20:00Z" },
          ],
        },
      },
      {
        method: "GET",
        url: "https://api.github.com/repos/o/r/actions/runs?per_page=100",
        response: {
          status: 200,
          json: {
            workflow_runs: [
              {
                name: "CI",
                html_url: "https://github.com/o/r/actions/runs/1",
                created_at: "2026-12-19T08:00:00Z",
                conclusion: "failure",
              },
              {
                name: "CI",
                html_url: "https://github.com/o/r/actions/runs/2",
                created_at: "2026-12-19T08:00:00Z",
                conclusion: "success",
              },
              {
                name: "CI old",
                html_url: "https://github.com/o/r/actions/runs/3",
                created_at: "2026-12-01T08:00:00Z",
                conclusion: "failure",
              },
            ],
          },
        },
      },
      {
        method: "GET",
        prefix: true,
        url: "https://api.github.com/repos/o/r/commits?since=",
        response: { status: 200, json: [{}, {}] },
      },
    ],
  };
  const { gh } = await githubWith(goodScenario, singleEnv());
  const row = await gh.readRepo(
    { full: "o/r", pushedAt: "2026-12-19T08:00:00Z" },
    new Date("2026-12-19T07:00:00Z")
  );
  assert.equal(row.openIssues, 2);
  assert.equal(row.openPulls, 2);
  assert.equal(row.issuesOpened, 1);
  assert.equal(row.commits, 2);
  assert.equal(row.mergedPulls, 1);
  assert.equal(row.failedRuns.length, 1);
  assert.equal(row.capped, false);

  const badVariants = [
    {
      url: "https://api.github.com/repos/o/r/issues?state=open&per_page=100&sort=created&direction=desc",
      json: { not: "a list" },
    },
    {
      url: "https://api.github.com/repos/o/r/pulls?state=open&per_page=100",
      json: { not: "a list" },
    },
    {
      url: "https://api.github.com/repos/o/r/pulls?state=closed&per_page=50&sort=updated&direction=desc",
      json: [null],
    },
    {
      url: "https://api.github.com/repos/o/r/actions/runs?per_page=100",
      json: { workflow_runs: {} },
    },
    {
      url: "https://api.github.com/repos/o/r/commits?since=",
      prefix: true,
      json: { not: "a list" },
    },
  ];
  for (const variant of badVariants) {
    const routes = goodScenario.routes.map((route) =>
      route.url === variant.url ? { ...route, response: { status: 200, json: variant.json } } : route
    );
    const bad = await githubWith({ routes }, singleEnv());
    await assert.rejects(
      () =>
        bad.gh.readRepo(
          { full: "o/r", pushedAt: "2026-12-19T08:00:00Z" },
          new Date("2026-12-19T07:00:00Z")
        ),
      (error) => {
        assert.match(error.message, /invalid|list|object/i);
        assert.ok(!error.message.includes("\n"));
        return true;
      }
    );
  }
});

test("github readRepo rejects an unsafe run URL from the API", async () => {
  const scenarios = [
    "javascript:alert(1)",
    "https://evil.example/o/r/actions/runs/1",
    "https://github.com/o/r/actions/runs/1\n### fake",
  ];
  for (const htmlUrl of scenarios) {
    const { gh } = await githubWith(
      {
        routes: [
          {
            method: "GET",
            url: "https://api.github.com/repos/o/r/issues?state=open&per_page=100&sort=created&direction=desc",
            response: { status: 200, json: [] },
          },
          {
            method: "GET",
            url: "https://api.github.com/repos/o/r/pulls?state=open&per_page=100",
            response: { status: 200, json: [] },
          },
          {
            method: "GET",
            url: "https://api.github.com/repos/o/r/pulls?state=closed&per_page=50&sort=updated&direction=desc",
            response: { status: 200, json: [] },
          },
          {
            method: "GET",
            url: "https://api.github.com/repos/o/r/actions/runs?per_page=100",
            response: {
              status: 200,
              json: {
                workflow_runs: [
                  {
                    name: "CI",
                    html_url: htmlUrl,
                    created_at: "2026-12-19T08:00:00Z",
                    conclusion: "failure",
                  },
                ],
              },
            },
          },
          {
            method: "GET",
            prefix: true,
            url: "https://api.github.com/repos/o/r/commits?since=",
            response: { status: 200, json: [] },
          },
        ],
      },
      singleEnv()
    );
    await assert.rejects(
      () =>
        gh.readRepo(
          { full: "o/r", pushedAt: "2026-12-19T08:00:00Z" },
          new Date("2026-12-19T07:00:00Z")
        ),
      /invalid|url/i
    );
  }
});
