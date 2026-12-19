import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { runCli, oneErrorLine, cleanEnv } from "./helpers.mjs";
import { mergeState } from "../jobs/state.mjs";

const NOW = new Date("2026-12-19T12:00:00.000Z");

test("mergeState returns sorted keys and sorted fresh failures", () => {
  const known = {
    "https://github.com/o/r/actions/runs/1": {
      repo: "o/r",
      name: "CI",
      firstSeen: "2026-12-18T12:00:00.000Z",
    },
  };
  const failures = [
    { url: "https://github.com/o/r/actions/runs/3", repo: "o/r", name: "CI 3" },
    { url: "https://github.com/o/r/actions/runs/2", repo: "o/r", name: "CI 2" },
    { url: "https://github.com/o/r/actions/runs/1", repo: "o/r", name: "CI" },
  ];
  const { next, fresh } = mergeState(known, failures, NOW);
  assert.deepEqual(Object.keys(next), [
    "https://github.com/o/r/actions/runs/1",
    "https://github.com/o/r/actions/runs/2",
    "https://github.com/o/r/actions/runs/3",
  ]);
  assert.deepEqual(
    fresh.map((run) => run.url),
    [
      "https://github.com/o/r/actions/runs/2",
      "https://github.com/o/r/actions/runs/3",
    ]
  );
  assert.equal(next["https://github.com/o/r/actions/runs/2"].firstSeen, NOW.toISOString());
});

test("mergeState rejects wrong-type known state and failures plainly", () => {
  assert.throws(() => mergeState(null, [], NOW), /known/i);
  assert.throws(() => mergeState([], [], NOW), /known/i);
  assert.throws(
    () =>
      mergeState(
        { "https://github.com/o/r/actions/runs/1": { repo: "o/r", name: "CI", firstSeen: "bad" } },
        [],
        NOW
      ),
    /known|firstSeen/i
  );
  assert.throws(
    () =>
      mergeState(
        { "__proto__": { repo: "o/r", name: "CI", firstSeen: NOW.toISOString() } },
        [],
        NOW
      ),
    /known|url/i
  );
  assert.throws(() => mergeState({}, {}, NOW), /failures|list/i);
  assert.throws(() => mergeState({}, [null], NOW), /failure/i);
  assert.throws(() => mergeState({}, [{ url: "not a url", repo: "o/r", name: "CI" }], NOW), /url/i);
  assert.throws(
    () =>
      mergeState(
        {},
        [
          { url: "https://github.com/o/r/actions/runs/1", repo: "o/r", name: "CI" },
          { url: "https://github.com/o/r/actions/runs/1", repo: "o/r", name: "CI" },
        ],
        NOW
      ),
    /duplicate/i
  );
  assert.throws(() => mergeState({}, [], new Date("bad")), /time|date/i);
});

function eventFixture(content) {
  const dir = mkdtempSync(path.join(tmpdir(), "router-test-"));
  const file = path.join(dir, "event.json");
  if (content !== undefined) writeFileSync(file, content, "utf8");
  return { dir, file };
}

test("router refuses missing, empty, corrupt, wrong-type and oversized event data", () => {
  const missing = eventFixture(undefined);
  for (const event of [
    { path: missing.file },
    { path: "" },
    { path: undefined, name: "push" },
    { content: "" },
    { content: "{" },
    { content: "[]" },
    { content: "null" },
    { content: '"text"' },
    { content: JSON.stringify({ ref: "x".repeat(1024 * 1024 + 10) }) },
  ]) {
    const { file } = event.content !== undefined ? eventFixture(event.content) : event;
    const env = { GITHUB_EVENT_NAME: event.name || "push" };
    if (event.path === undefined && event.name !== "push") {
      env.GITHUB_EVENT_PATH = undefined;
    } else if (event.path !== undefined || file) {
      env.GITHUB_EVENT_PATH = file || event.path;
    } else {
      env.GITHUB_EVENT_PATH = undefined;
    }
    const result = runCli("router.mjs", [], { env });
    assert.notEqual(result.status, 0, `status for ${JSON.stringify(event.content)?.slice(0, 30)}`);
    assert.ok(oneErrorLine(result.stderr), `stderr was: ${result.stderr}`);
  }
});

test("router refuses bad arguments and bad event names plainly", () => {
  const { file } = eventFixture("{}");
  for (const args of [["--bad"], ["extra"]]) {
    const result = runCli("router.mjs", args, {
      env: { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: file },
    });
    assert.notEqual(result.status, 0);
    assert.ok(oneErrorLine(result.stderr), result.stderr);
  }
  for (const name of ["Push\nfake", "bad name", "../push"]) {
    const result = runCli("router.mjs", [], {
      env: { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: file },
    });
    assert.notEqual(result.status, 0);
    assert.ok(oneErrorLine(result.stderr), result.stderr);
  }
});

test("router keeps output on one line and redacts tokens", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "router-test-"));
  const file = path.join(dir, "event.json");
  const summary = path.join(dir, "summary.md");
  const token = "ghp_SECRETSECRET1234567890";
  writeFileSync(
    file,
    JSON.stringify({
      ref: "refs/heads/main\n## Fake heading",
      commits: [{}, {}],
      pusher: { name: `bot ${token}` },
    }),
    "utf8"
  );
  const result = runCli("router.mjs", [], {
    env: {
      GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: file,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(!result.stdout.includes(token));
  assert.ok(!result.stdout.includes("\n## Fake heading"));
  assert.equal(result.stdout.trim().split("\n").length, 1);
  const text = readFileSync(summary, "utf8");
  assert.ok(!text.includes(token));
  assert.ok(!text.includes("\n## Fake heading"));
});

test("router accepts a valid event with an unknown handler without error", () => {
  const { file } = eventFixture(JSON.stringify({ action: "edited" }));
  const result = runCli("router.mjs", [], {
    env: { GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: file },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No handler/);
});

test("router treats an unset event path as manual and stays clean", () => {
  const result = runCli("router.mjs", [], {
    env: { GITHUB_EVENT_PATH: undefined },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Manual run/);
});
