import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflow = (name) => readFileSync(path.join(REPO, ".github", "workflows", name), "utf8");

function jobBlock(text, name) {
  const start = text.search(new RegExp(`^  ${name}:\\n`, "m"));
  assert.notEqual(start, -1, `missing job ${name}`);
  const rest = text.slice(start + 1);
  const next = rest.search(/^  [a-zA-Z0-9_-]+:\n/m);
  return next === -1 ? rest : rest.slice(0, next);
}

test("scheduler workflows keep their overlap guards", () => {
  const schedule = workflow("scheduled-job.yml");
  assert.match(schedule, /^concurrency:\n  group: schedule-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false\n/m);
  const complexity = workflow("complexity.yml");
  assert.match(complexity, /^concurrency:\n  group: complexity-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false\n/m);
  const selfCheck = workflow("self-check.yml");
  assert.match(selfCheck, /^concurrency:\n  group: self-check-\$\{\{ github\.event\.schedule \|\| 'manual' \}\}\n  cancel-in-progress: false\n/m);
  for (const job of ["check", "keepalive"]) {
    const block = jobBlock(selfCheck, job);
    assert.match(block, /^    concurrency:\n      group: status-writers-main\n      cancel-in-progress: false\n/m);
  }
});

test("Jermont schedules and job timeouts are unchanged", () => {
  const expected = [
    ["scheduled-job.yml", ['- cron: "7 * * * *"', '- cron: "20 7 * * *"'], 2],
    ["complexity.yml", ['- cron: "40 6 * * 1"'], 1],
    ["self-check.yml", ["- cron: '9,24,39,54 * * * *'", "- cron: '8 4 1 * *'"], 2],
  ];
  for (const [file, crons, jobs] of expected) {
    const text = workflow(file);
    for (const cron of crons) {
      assert.ok(text.includes(cron), `${file} lost ${cron}`);
    }
    const runsOn = (text.match(/^\s*runs-on:/gm) || []).length;
    const timeouts = (text.match(/^\s*timeout-minutes:/gm) || []).length;
    assert.equal(runsOn, jobs, `${file} changed its job count`);
    assert.equal(timeouts, jobs, `${file} has a job without timeout-minutes`);
    for (const action of [...text.matchAll(/^\s*-?\s*uses:\s+(\S+)/gm)].map((m) => m[1])) {
      assert.match(action, /@[0-9a-f]{40}$/, `${file} action is not pinned: ${action}`);
    }
  }
});

test("catch-up rules stay in the self-check scheduler scripts", () => {
  const heal = readFileSync(path.join(REPO, ".github", "self-check", "heal_missed_schedules.py"), "utf8");
  assert.match(heal, /def on_cooldown\(/, "heal cooldown rule was removed");
  assert.match(heal, /on_cooldown\(state, key, now, cooldown\)/, "heal no longer checks cooldown");
  assert.match(heal, /GAP_TOLERANCE_MINUTES\s*=\s*1\b/, "heal one-minute gap tolerance was removed");
  assert.match(heal, /gap\s*=\s*workflow_gap_minutes\(workflow,\s*now\)/, "heal cron-derived gap rule was removed");
  assert.match(heal, /if\s+age\s*<=\s*gap\s*\+\s*GAP_TOLERANCE_MINUTES\s*:/, "heal expected-gap tolerance threshold was removed");
  assert.match(heal, /age_seconds\s*<=\s*\(2\s*\*\s*gap\s*\+\s*GAP_TOLERANCE_MINUTES\)\s*\*\s*60/, "heal legacy staleness threshold was removed");
  assert.match(heal, /def self_check_key\(/, "heal shared day key was removed");
  assert.match(heal, /state\["dispatches"\]\[key\] = stamp/, "heal no longer records a dispatch");

  const selfCheck = readFileSync(path.join(REPO, ".github", "self-check", "self_check.py"), "utf8");
  assert.match(selfCheck, /age > 2 \* workflow\["period_minutes"\]/, "self-check lateness threshold was removed");
  assert.match(selfCheck, /now\.strftime\("%Y-%m-%d"\)/, "self-check daily dispatch key was removed");
  assert.match(selfCheck, /key in state\["dispatches"\]/, "self-check no longer skips an already dispatched job");
  assert.match(selfCheck, /FAILED = \("failure", "timed_out", "startup_failure"\)/, "failed-run rule was weakened");
});

test("heal skips a last run inside the expected gap before dispatch", () => {
  const heal = readFileSync(path.join(REPO, ".github", "self-check", "heal_missed_schedules.py"), "utf8");
  const gapRule = heal.indexOf("gap = workflow_gap_minutes(workflow, now)");
  const skipRule = heal.indexOf("if age <= gap + GAP_TOLERANCE_MINUTES:");
  const dispatch = heal.indexOf("client.post(dispatch_path, {\"ref\": \"main\"})");
  assert.ok(gapRule !== -1, "heal expected-gap rule was removed");
  assert.ok(skipRule > gapRule, "heal no longer compares age with the expected gap");
  assert.ok(dispatch > skipRule, "heal no longer skips inside the gap before it dispatches");
});

test("scripts named by workflows exist and direct scripts are executable", () => {
  const folder = path.join(REPO, ".github", "workflows");
  for (const file of readdirSync(folder).filter((name) => name.endsWith((".yml", ".yaml")))) {
    const text = readFileSync(path.join(folder, file), "utf8");
    for (const match of text.matchAll(/\bnode\s+(jobs\/[A-Za-z0-9_.-]+)/g)) {
      assert.ok(existsSync(path.join(REPO, match[1])), `${file} names missing script ${match[1]}`);
    }
    for (const match of text.matchAll(/\bpython3\s+(\.github\/[A-Za-z0-9_./-]+)/g)) {
      assert.ok(existsSync(path.join(REPO, match[1])), `${file} names missing script ${match[1]}`);
    }
    for (const match of text.matchAll(/\b(?:bash|sh)\s+(hooks\/[A-Za-z0-9_./-]+)/g)) {
      assert.ok(existsSync(path.join(REPO, match[1])), `${file} names missing script ${match[1]}`);
    }
    for (const match of text.matchAll(/^\s*(?:-\s*)?run:\s*\.\/([A-Za-z0-9_./-]+)/gm)) {
      const target = path.join(REPO, match[1]);
      assert.ok(existsSync(target), `${file} names missing script ${match[1]}`);
      const mode = statSync(target).mode;
      assert.ok((mode & 0o111) !== 0, `${file} runs non-executable script ${match[1]}`);
    }
  }
});
