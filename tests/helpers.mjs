import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFetch } from "./mock-fetch-core.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PRELOAD = pathToFileURL(path.join(ROOT, "tests", "fetch-preload.mjs")).href;
const originalFetch = globalThis.fetch;
let importSeq = 0;

export function tempDir(prefix = "automations-test-") {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function installFetch(scenario) {
  const mock = createFetch(scenario);
  globalThis.fetch = mock.fetch;
  return mock;
}

export function restoreFetch() {
  globalThis.fetch = originalFetch;
}

export function withFetch(scenario, fn) {
  const mock = installFetch(scenario);
  return Promise.resolve()
    .then(() => fn(mock))
    .finally(() => {
      restoreFetch();
    });
}

export async function importFresh(relativePath, env = {}) {
  const saved = new Map();
  for (const key of Object.keys(env)) {
    saved.set(key, process.env[key]);
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = String(env[key]);
  }
  try {
    const url = pathToFileURL(path.join(ROOT, relativePath)).href + `?case=${++importSeq}`;
    return await import(url);
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITHUB_REPOSITORY",
    "GITHUB_EVENT_NAME",
    "GITHUB_EVENT_PATH",
    "GITHUB_STEP_SUMMARY",
    "REPOS",
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

export function runCli(script, args = [], options = {}) {
  const dir = options.dir || tempDir();
  const scenario = options.scenario || { routes: [] };
  const scenarioFile = path.join(dir, `scenario-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const logFile = `${scenarioFile}.calls`;
  writeFileSync(scenarioFile, JSON.stringify({ ...scenario, log: logFile }), "utf8");
  const env = cleanEnv({
    ...(options.env || {}),
    MOCK_FETCH_FILE: scenarioFile,
  });
  const result = spawnSync(process.execPath, ["--import", PRELOAD, path.join(ROOT, "jobs", script), ...args], {
    cwd: options.cwd || ROOT,
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  const calls = existsSync(logFile) ? JSON.parse(readFileSync(logFile, "utf8")) : [];
  return { ...result, calls };
}

export function oneErrorLine(stderr) {
  const lines = String(stderr).trimEnd().split(/\r?\n/).filter(Boolean);
  if (lines.length !== 1) return false;
  if (!lines[0].startsWith("Error: ")) return false;
  if (/^\s+at\s/m.test(lines[0])) return false;
  return !/TypeError:|SyntaxError:|RangeError:/.test(lines[0]);
}
