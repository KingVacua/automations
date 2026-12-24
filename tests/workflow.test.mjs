import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = path.join(REPO, ".github", "workflows", "ci.yml");
const REQUIRED_PATHS = [
  ".github/workflows/**",
  ".github/workflows/ci.yml",
  ".github/self-check/**",
  "jobs/**",
  "tests/**",
  "hooks/**",
  "install.sh",
  "package.json",
  "status/**",
  ".pre-push-audit.conf.example",
];

test("ci workflow triggers on source, hook, installer and test changes", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  const start = text.indexOf("\non:\n");
  const end = text.indexOf("\npermissions:\n");
  assert.ok(start !== -1 && end > start, "ci workflow has no on: block before permissions:");
  const onBlock = text.slice(start, end);

  assert.match(onBlock, /^  push:\n/m);
  assert.match(onBlock, /^  pull_request:\n/m);
  assert.match(onBlock, /^  workflow_dispatch:\s*$/m);
  assert.match(onBlock, /^    branches: \[main\]\n/m);

  for (const required of REQUIRED_PATHS) {
    const count = onBlock.split(`'${required}'`).length - 1;
    assert.ok(count >= 1, `trigger path ${required} must be in push`);
  }
  const prStart = onBlock.indexOf("\n  pull_request:\n");
  const prEnd = onBlock.indexOf("\n  workflow_dispatch:");
  assert.ok(prStart !== -1 && prEnd > prStart, "ci workflow has no pull_request block");
  const prBlock = onBlock.slice(prStart, prEnd);
  assert.ok(
    !/^\s+paths(-ignore)?:/m.test(prBlock),
    "pull_request must run on every pull request so the required test check reports"
  );
});

test("ci workflow keeps the test job, timeout, permissions and pinned actions", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  assert.match(text, /^  test:\n/m);
  assert.match(text, /^    timeout-minutes: 10\n/m);
  assert.match(text, /^permissions:\n  contents: read\n/m);
  assert.match(text, /^        run: npm test\n/m);
  const uses = [...text.matchAll(/^\s*-?\s*uses:\s+(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length > 0, "ci workflow has no uses: steps");
  for (const action of uses) {
    assert.match(action, /@[0-9a-f]{40}$/, `action is not pinned to a full commit SHA: ${action}`);
  }
});

test("schedule digest job keeps read-only issues permission for its issues read", () => {
  const schedule = path.join(REPO, ".github", "workflows", "scheduled-job.yml");
  const text = readFileSync(schedule, "utf8");
  const start = text.search(/^  digest:\n/m);
  assert.notEqual(start, -1, "scheduled-job.yml has no digest job");
  const rest = text.slice(start + 1);
  const next = rest.search(/^  [a-zA-Z0-9_-]+:\n/m);
  const block = next === -1 ? rest : rest.slice(0, next);
  assert.match(
    block,
    /^    permissions:\n      contents: read\b[^\n]*\n      issues: read\b[^\n]*\n/m,
    "digest job must grant issues: read for GET /repos/{repo}/issues"
  );
  assert.ok(!/issues:\s*write/.test(block), "digest job must not get issues: write");
});
