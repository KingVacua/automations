import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importFresh } from "./helpers.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-29T12:00:00.000Z");
const TITLE = "Carrier sync drift report";

async function mod(env = {}) {
  return importFresh("jobs/carrier-sync-drift.mjs", {
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GITHUB_REPOSITORY: "KingVacua/automations",
    ...env,
  });
}

function row(repo, state = "in sync", firstProblem = "none") {
  return { repo, state, first_problem: firstProblem };
}

function fakeCall(existing = []) {
  const calls = [];
  async function call(url, options = {}) {
    calls.push({ url, options });
    if ((options.method || "GET") === "GET" && url.includes("/issues?")) {
      const found = url.match(/[?&]page=(\d+)/);
      const page = found ? Number(found[1]) : 1;
      return page === 1 ? existing : [];
    }
    if (options.method === "PATCH") return { number: 7 };
    if (options.method === "POST") return { number: 8 };
    throw new Error(`unexpected call ${options.method || "GET"} ${url}`);
  }
  return { calls, call };
}

async function runWith(rows, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "carrier-drift-test-"));
  const file = path.join(dir, "drift.json");
  writeFileSync(file, JSON.stringify({ repos: rows }), "utf8");
  const summary = [];
  const written = [];
  const warnings = [];
  const { calls, call } = fakeCall(options.existing || []);
  const m = await mod({ GH_TOKEN: options.token === undefined ? "ghp_test_token_123456" : options.token });
  const result = await m.run(file, {
    now: NOW,
    readReport: async () => readFileSync(file, "utf8"),
    appendSummary: async (text) => summary.push(text),
    writeFile: async (target, text) => written.push({ target, text }),
    upsert: (reportRows, at) => m.upsertIssue(reportRows, at, call, "KingVacua/automations"),
  });
  return { m, result, summary, written, warnings, calls };
}

test("carrier sync drift: all in sync writes the table and opens one issue", async () => {
  const rows = [
    row("KingVacua/a"),
    row("KingVacua/b"),
    row("KingVacua/c"),
  ];
  const { result, summary, written, calls } = await runWith(rows);
  assert.equal(result.issue, "opened");
  assert.equal(summary.length, 1);
  const text = summary[0];
  assert.match(text, /\| Repo \| Shared file state \| First problem \|/);
  for (const name of ["KingVacua/a", "KingVacua/b", "KingVacua/c"]) {
    assert.ok(text.includes(`\`${name}\` | in sync | none`), text);
  }
  assert.match(text, /in sync: 3\. behind: 0\. missing file: 0\. unreadable: 0\./);
  assert.equal(written.length, 1);
  assert.equal(written[0].target, "reports/carrier-sync-drift.md");

  const posts = calls.filter((item) => item.options.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/repos/KingVacua/automations/issues");
  const body = JSON.parse(posts[0].options.body);
  assert.equal(body.title, TITLE);
  assert.match(body.body, /Carrier sync drift report/);
  assert.ok(!calls.some((item) => item.url.includes("/comments")), "must never post a comment");
});

test("carrier sync drift: one repo behind updates the same open issue in place", async () => {
  const problem =
    "hooks/pre-push-audit.sh differs from canonical KingVacua/pre-push-audit main hooks/pre-push-audit.sh by 12 bytes (100 bytes here, 112 bytes there).";
  const rows = [
    row("KingVacua/a"),
    row("KingVacua/b", "behind", problem),
    row("KingVacua/c"),
  ];
  const existing = [
    { number: 7, title: TITLE, state: "open", body: "old body" },
    { number: 9, title: "Other issue", state: "open", body: "other" },
  ];
  const { result, summary, calls } = await runWith(rows, { existing });
  assert.equal(result.issue, "updated");
  assert.ok(summary[0].includes("`KingVacua/b` | behind | "), summary[0]);
  assert.ok(summary[0].includes("differs from canonical"), summary[0]);
  assert.match(summary[0], /in sync: 2\. behind: 1\. missing file: 0\. unreadable: 0\./);

  const patches = calls.filter((item) => item.options.method === "PATCH");
  assert.equal(patches.length, 1);
  assert.equal(patches[0].url, "/repos/KingVacua/automations/issues/7");
  assert.ok(!calls.some((item) => item.options.method === "POST"), "must not open a second issue");
  assert.ok(!calls.some((item) => item.url.includes("/comments")), "must never post a comment");
  assert.ok(!calls.some((item) => item.url.includes("/issues/9")), "must not touch another issue");
});

test("carrier sync drift: one file missing shows missing file and the first problem", async () => {
  const problem =
    "install.sh is missing from KingVacua/c. The shared-files table lists this repo. Copy install.sh from KingVacua/pre-push-audit into it.";
  const rows = [
    row("KingVacua/a"),
    row("KingVacua/b"),
    row("KingVacua/c", "missing file", problem),
  ];
  const { summary, calls } = await runWith(rows);
  const text = summary[0];
  assert.ok(text.includes("`KingVacua/c` | missing file | "), text);
  assert.ok(text.includes("install.sh is missing from KingVacua/c"), text);
  assert.match(text, /in sync: 2\. behind: 0\. missing file: 1\. unreadable: 0\./);
  assert.ok(!calls.some((item) => item.url.includes("/comments")));
});

test("carrier sync drift: one repo that errors on read is unreadable and the run stays green", async () => {
  const problem = "repository could not be cloned: fatal: unable to access repository.";
  const rows = [
    row("KingVacua/a"),
    row("KingVacua/b"),
    row("KingVacua/c", "unreadable", problem),
  ];
  const { result, summary, calls } = await runWith(rows);
  // run() resolves: one unreadable repository never fails the run.
  assert.equal(result.issue, "opened");
  const text = summary[0];
  assert.ok(text.includes("`KingVacua/c` | unreadable | "), text);
  assert.ok(text.includes("could not be cloned"), text);
  assert.match(text, /in sync: 2\. behind: 0\. missing file: 0\. unreadable: 1\./);
  const posts = calls.filter((item) => item.options.method === "POST");
  assert.equal(posts.length, 1);
  assert.match(JSON.parse(posts[0].options.body).body, /unreadable/);
});
