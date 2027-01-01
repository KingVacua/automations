import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS = path.join(REPO, ".github", "workflows");
const ONE_TIME = /(^|[-_])(apply|patch|tmp|temp)([-_.]|$)|(^|[-_])apply[-_]|[-_]apply([-_.]|$)/i;

test("no one-time apply, patch or temp workflow is on main", () => {
  const found = readdirSync(WORKFLOWS)
    .filter((name) => /\.ya?ml$/.test(name))
    .filter((name) => ONE_TIME.test(name))
    .sort();
  assert.deepEqual(found, [], `one-time workflow files must not be added: ${found.join(", ")}`);
});
