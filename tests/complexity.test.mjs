import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { importFresh, withFetch, runCli, oneErrorLine, tempDir } from "./helpers.mjs";

const API = "https://api.github.com";
const NOW = new Date("2026-12-19T12:00:00.000Z");
const TOKEN = "ghp_SUPERSECRETTOKEN123456";

async function complexityWith(scenario, env = {}) {
  return withFetch(scenario, async (mock) => {
    const mod = await importFresh("jobs/complexity.mjs", {
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GITHUB_REPOSITORY: "o/r",
      REPOS: undefined,
      ...env,
    });
    return { mod, mock };
  });
}

function resultOver(extra = {}) {
  return {
    files: 401,
    sizeKb: 100,
    workflows: 1,
    largest: [{ path: "big.txt", kb: 300 }],
    over: [{ metric: "files", value: 401, limit: 400 }],
    ...extra,
  };
}

test("complexity summarize rejects wrong-type, negative and non-finite file data", async () => {
  const { mod } = await complexityWith({ routes: [] });
  assert.throws(() => mod.summarize(null), /entries|list|invalid/i);
  assert.throws(() => mod.summarize({}), /entries|list|invalid/i);
  assert.throws(() => mod.summarize([null]), /file|entry|invalid/i);
  assert.throws(() => mod.summarize([{ path: 7, size: 1 }]), /path|invalid/i);
  assert.throws(() => mod.summarize([{ path: "a", size: "1" }]), /size|invalid/i);
  assert.throws(() => mod.summarize([{ path: "a", size: -1 }]), /size|invalid/i);
  assert.throws(() => mod.summarize([{ path: "a", size: Number.NaN }]), /size|invalid/i);
  assert.throws(() => mod.counted(null), /path|invalid/i);
});

test("complexity issueBody escapes unsafe paths and redacts tokens", async () => {
  const { mod } = await complexityWith({ routes: [] });
  const token = "ghp_SECRETSECRET1234567890";
  const evil = `src/\`code\`|x\n<script>alert(1)</script> ${token}`;
  const result = mod.summarize([{ path: evil, size: 300 * 1024 }, { path: "a.txt", size: 10 }]);
  const body = mod.issueBody({ full: "o/r" }, result, NOW);
  assert.ok(!body.includes(token), "token appeared in issue body");
  assert.ok(!body.includes("<script>"), "raw HTML appeared in issue body");
  assert.ok(!body.includes("`code`"), "raw backtick path appeared in issue body");
  assert.ok(!body.includes("|x\n<script>"), "raw newline or pipe appeared in issue body");
  assert.match(body, /\\\|/, "pipe was not escaped");
  assert.match(body, /src\/'code'/);
});

test("complexity trigger updates an existing open issue found after page one", async () => {
  const { mod } = await complexityWith({ routes: [] });
  const title = "Compression needed: o/r";
  const calls = [];
  let page = 0;
  async function call(url, options = {}) {
    calls.push({ url, options });
    if (url.includes("state=open")) {
      page += 1;
      if (page === 1) {
        return Array.from({ length: 100 }, (_, index) => ({
          number: index + 1,
          title: `other ${index}`,
          body: "",
        }));
      }
      return [{ number: 42, title, body: "old body", state: "open" }];
    }
    if (options.method === "PATCH") return { number: 42 };
    throw new Error(`unexpected call ${url}`);
  }
  const status = await mod.trigger({ full: "o/r" }, resultOver(), NOW, call);
  assert.equal(status, "updated");
  const patch = calls.find((item) => item.options.method === "PATCH");
  assert.ok(patch, "expected PATCH");
  assert.match(patch.url, /\/issues\/42$/);
  assert.ok(!calls.some((item) => item.options.method === "POST"));
});

test("complexity trigger refuses a malformed issue list plainly", async () => {
  const { mod } = await complexityWith({ routes: [] });
  const status = await mod.trigger({ full: "o/r" }, resultOver(), NOW, async () => ({ not: "a list" }));
  assert.match(status, /^failed: /);
  assert.ok(!/is not a function/.test(status), status);
  assert.match(status, /invalid|list/i);
});

test("complexity trigger reopens a closed issue only when a limit is crossed", async () => {
  const { mod } = await complexityWith({ routes: [] });
  const title = "Compression needed: o/r";
  const calls = [];
  async function call(url, options = {}) {
    calls.push({ url, options });
    if (url.includes("state=open")) return [];
    if (url.includes("state=closed")) {
      return [{ number: 9, title, body: "old closed", state: "closed" }];
    }
    if (options.method === "PATCH") return { number: 9 };
    throw new Error(`unexpected call ${url}`);
  }
  const status = await mod.trigger({ full: "o/r" }, resultOver(), NOW, call);
  assert.equal(status, "reopened");
  const patch = calls.find((item) => item.options.method === "PATCH");
  assert.ok(patch, "expected PATCH to reopen");
  const payload = JSON.parse(patch.options.body);
  assert.equal(payload.state, "open");
  assert.match(payload.body, /Measured:/);
  assert.ok(!calls.some((item) => item.options.method === "POST"));

  const noReasonCalls = [];
  const noReason = await mod.trigger({ full: "o/r" }, resultOver({ over: [] }), NOW, async (url) => {
    noReasonCalls.push(url);
    throw new Error("should not call API");
  });
  assert.match(noReason, /not triggered|current/i);
  assert.equal(noReasonCalls.length, 0);
});

test("complexity API normalizes failures, redacts tokens and caps responses", async () => {
  const cases = [
    {
      name: "non-200",
      response: { status: 500, statusText: `bad ${TOKEN}\nline2` },
      pattern: /500|bad/i,
    },
    {
      name: "rate limit",
      response: {
        status: 403,
        statusText: "rate limited",
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "bad" },
      },
      pattern: /rate limit/i,
    },
    { name: "timeout", response: { timeout: true }, pattern: /timed out/i },
    { name: "network", response: { networkError: "simulated failure" }, pattern: /request failed/i },
    {
      name: "invalid json",
      response: { status: 200, body: `{"secret":"${TOKEN}"` },
      pattern: /invalid JSON/i,
    },
    { name: "empty", response: { status: 200, body: "" }, pattern: /empty/i },
    {
      name: "large",
      response: { status: 200, repeat: { char: "x", count: 5_000_000 } },
      pattern: /too large/i,
    },
  ];
  for (const item of cases) {
    await withFetch(
      {
        routes: [
          {
            method: "GET",
            url: `${API}/test`,
            response: item.response,
          },
        ],
      },
      async () => {
        const mod = await importFresh("jobs/complexity.mjs", {
          GH_TOKEN: TOKEN,
          GITHUB_REPOSITORY: "o/r",
        });
        await assert.rejects(
          () => mod.api("/test"),
          (error) => {
            assert.match(error.message, item.pattern, item.name);
            assert.ok(!error.message.includes(TOKEN), `${item.name} leaked token`);
            assert.ok(!error.message.includes("\n"), `${item.name} had newline`);
            assert.ok(!/TypeError:|SyntaxError:|RangeError:/.test(error.message), item.name);
            return true;
          }
        );
      }
    );
  }
});

test("complexity readTree rejects wrong-type API data plainly", async () => {
  const { mod } = await complexityWith({ routes: [] });
  const badCases = [
    async () => ({ tree: { not: "a list" } }),
    async () => ({ tree: [null] }),
    async () => ({ tree: [{ type: "blob", path: 7, size: 1 }] }),
    async () => ({ tree: [{ type: "blob", path: "a", size: "big" }] }),
    async () => null,
  ];
  for (const call of badCases) {
    await assert.rejects(
      () => mod.readTree({ full: "o/r", branch: "main" }, call),
      (error) => {
        assert.match(error.message, /invalid|list|tree/i);
        assert.ok(!error.message.includes("is not a function"));
        assert.ok(!error.message.includes("is not iterable"));
        return true;
      }
    );
  }
  const good = await mod.readTree({ full: "o/r", branch: "main" }, async () => ({
    tree: [{ type: "blob", path: "a.txt", size: 12 }],
    truncated: false,
  }));
  assert.deepEqual(good, { files: [{ path: "a.txt", size: 12 }], truncated: false });
});

test("complexity publicRepos stops at the page cap and refuses wrong types", async () => {
  const { mod } = await complexityWith({ routes: [] });
  let calls = 0;
  const repos = await mod.publicRepos("o", async () => {
    calls += 1;
    return Array.from({ length: 100 }, (_, index) => ({ full_name: `o/r${calls}-${index}` }));
  });
  assert.equal(calls, 10);
  assert.equal(repos.length, 1000);
  await assert.rejects(() => mod.publicRepos("o", async () => ({ not: "a list" })), /invalid|list/i);
});

test("complexity scan keeps every repository visible and stops after a rate limit", async () => {
  const { mod } = await complexityWith({ routes: [] });
  const repos = [
    { full: "o/a", branch: "main" },
    { full: "o/b", branch: "main" },
    { full: "o/c", branch: "main" },
    { full: "o/d", branch: "main" },
  ];
  const calls = [];
  async function call(url) {
    calls.push(url);
    if (url.includes("/repos/o/a/")) throw new Error("/repos/o/a -> 500 Internal");
    if (url.includes("/repos/o/b/")) {
      return { tree: [{ type: "blob", path: "a.txt", size: 100 }], truncated: false };
    }
    if (url.includes("/repos/o/c/")) {
      const error = new Error("GitHub rate limit reached. resets later");
      error.code = "RATE_LIMIT";
      throw error;
    }
    throw new Error("should not call API for o/d");
  }
  const rows = await mod.scan(repos, call);
  assert.equal(rows.length, 4);
  assert.match(rows[0].error, /500/);
  assert.equal(rows[1].files, 1);
  assert.match(rows[2].error, /rate limit/i);
  assert.match(rows[3].error, /not read/i);
  assert.ok(!calls.some((url) => url.includes("/repos/o/d/")));
});

test("complexity warnings and reports escape unsafe text and redact tokens", async () => {
  const { mod } = await complexityWith({ routes: [] });
  const rows = [
    {
      repo: { full: "o/r" },
      error: `bad|\nmessage ${TOKEN}`,
      files: 0,
      sizeKb: 0,
      largest: [],
      workflows: 0,
      over: [],
      trigger: "failed: token " + TOKEN,
    },
  ];
  const report = mod.renderReport(rows, 0, ["o/r: failed: x\ny"], NOW);
  const again = mod.renderReport(rows, 0, ["o/r: failed: x\ny"], NOW);
  assert.equal(report, again);
  assert.ok(!report.includes(TOKEN));
  assert.ok(!report.includes("bad|\nmessage"));
  assert.ok(!report.includes("x\ny"));
  assert.match(report, /Compression triggers: 1/);

  const warnings = mod.readWarnings(rows);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].message.includes("\n"));
  assert.ok(!warnings[0].message.includes(TOKEN));

  const triggerWarnings = mod.triggerWarnings(rows);
  assert.equal(triggerWarnings.length, 1);
  assert.match(triggerWarnings[0].message, /token/);

  const logged = [];
  const oldLog = console.log;
  console.log = (line) => logged.push(String(line));
  try {
    mod.warning("title\nline", `msg ${TOKEN}\nnext`);
  } finally {
    console.log = oldLog;
  }
  const line = logged.join("\n");
  assert.match(line, /^::warning title=title%0Aline::/);
  assert.ok(!line.includes(TOKEN));
  assert.equal(line.split("\n").length, 1);
});

test("complexity refuses bad arguments plainly without a request", () => {
  for (const args of [["--bad"], ["extra"]]) {
    const result = runCli("complexity.mjs", args, { scenario: { routes: [] } });
    assert.notEqual(result.status, 0);
    assert.ok(oneErrorLine(result.stderr), result.stderr);
    assert.equal(result.calls.length, 0);
  }
});

test("complexity fails plainly on corrupt API response and still writes the report", () => {
  const dir = tempDir("complexity-test-");
  const result = runCli("complexity.mjs", [], {
    cwd: dir,
    env: { GH_TOKEN: "token", GITHUB_REPOSITORY: "o/r" },
    scenario: {
      routes: [
        {
          method: "GET",
          prefix: true,
          url: `${API}/user/repos?`,
          response: {
            status: 200,
            json: [
              {
                full_name: "o/r",
                pushed_at: "2026-12-19T08:00:00Z",
                archived: false,
                private: false,
              },
            ],
          },
        },
        {
          method: "GET",
          url: `${API}/repos/o/r`,
          response: { status: 200, json: { default_branch: "main" } },
        },
        {
          method: "GET",
          url: `${API}/repos/o/r/git/trees/main?recursive=1`,
          response: { status: 200, body: "{not json" },
        },
      ],
    },
  });
  assert.notEqual(result.status, 0);
  assert.ok(oneErrorLine(result.stderr), result.stderr);
  assert.ok(!/SyntaxError:|TypeError:/.test(result.stderr));
  assert.ok(existsSync(path.join(dir, "reports", "complexity.md")));
  assert.ok(existsSync(path.join(dir, "reports", "complexity.json")));
});

test("complexity keeps the old report when a write fails", () => {
  const dir = tempDir("complexity-write-");
  const target = path.join(dir, "reports", "complexity.md");
  mkdirSync(target, { recursive: true });
  const marker = path.join(target, "keep");
  writeFileSync(marker, "old", "utf8");
  const result = runCli("complexity.mjs", [], {
    cwd: dir,
    env: { GH_TOKEN: "token", GITHUB_REPOSITORY: "o/r" },
    scenario: {
      routes: [
        {
          method: "GET",
          prefix: true,
          url: `${API}/user/repos?`,
          response: {
            status: 200,
            json: [
              {
                full_name: "o/r",
                pushed_at: "2026-12-19T08:00:00Z",
                archived: false,
                private: false,
              },
            ],
          },
        },
        {
          method: "GET",
          url: `${API}/repos/o/r`,
          response: { status: 200, json: { default_branch: "main" } },
        },
        {
          method: "GET",
          url: `${API}/repos/o/r/git/trees/main?recursive=1`,
          response: { status: 200, json: { tree: [], truncated: false } },
        },
      ],
    },
  });
  assert.notEqual(result.status, 0);
  assert.ok(oneErrorLine(result.stderr), result.stderr);
  assert.ok(existsSync(marker));
  assert.ok(!result.stderr.includes(target));
  assert.ok(!result.stderr.includes(dir));
  assert.ok(!/EISDIR|ENOTDIR|EEXIST/.test(result.stderr), result.stderr);
});
