// Keeps the alarm quiet for a failure that was already reported.
// The list lives in the "Known broken runs" issue of this repository.
import { createError, isRecord, isValidGithubUrl, isValidRepoName, oneLine } from "./safe.mjs";

function validText(value, label, max = 500) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw createError(`known ${label} is invalid`, "DATA");
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw createError(`known ${label} is invalid`, "DATA");
  }
  return value;
}

export function validateUrl(value, label = "url") {
  if (typeof value !== "string" || !isValidGithubUrl(value)) {
    throw createError(`known failure ${label} is invalid`, "DATA");
  }
  return value;
}

export function validateKnownFailures(known) {
  if (!isRecord(known)) throw createError("known failures must be an object", "DATA");
  const proto = Object.getPrototypeOf(known);
  if (proto !== Object.prototype && proto !== null) {
    throw createError("known failures must be a plain object", "DATA");
  }
  for (const [url, before] of Object.entries(known)) {
    validateUrl(url);
    if (!isRecord(before)) throw createError("known failure entry is invalid", "DATA");
    validateUrl(url);
    if (!isValidRepoName(before.repo)) throw createError("known failure repo is invalid", "DATA");
    validText(before.name, "failure name");
    const firstSeen = before.firstSeen;
    if (typeof firstSeen !== "string" || !firstSeen.trim() || firstSeen.length > 64) {
      throw createError("known failure firstSeen is invalid", "DATA");
    }
    if (Number.isNaN(new Date(firstSeen).getTime())) {
      throw createError("known failure firstSeen is invalid", "DATA");
    }
  }
  return known;
}

// Merges the failures of this run with the failures from the previous check.
// A failure is new only when its address is not in the previous list.
// A failure that is gone from this run drops out of the list, so it can alarm
// again if it comes back later.
export function mergeState(known, failures, now = new Date()) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw createError("invalid time for state merge", "ARG");
  }
  validateKnownFailures(known);
  if (!Array.isArray(failures)) {
    throw createError("failures must be a list", "DATA");
  }

  const sorted = [];
  const seen = new Set();
  for (const run of failures) {
    if (!isRecord(run)) throw createError("failure entry must be an object", "DATA");
    const url = validateUrl(run.url);
    if (seen.has(url)) throw createError("duplicate failure url", "DATA");
    seen.add(url);
    if (!isValidRepoName(run.repo)) throw createError("failure repo is invalid", "DATA");
    const name = validText(run.name, "failure name");
    sorted.push({ url, repo: run.repo, name });
  }
  sorted.sort((a, b) => a.url.localeCompare(b.url));

  const next = {};
  const fresh = [];
  for (const run of sorted) {
    const before = Object.prototype.hasOwnProperty.call(known, run.url) ? known[run.url] : null;
    if (before) {
      next[run.url] = before;
    } else {
      fresh.push(run);
      next[run.url] = {
        repo: oneLine(run.repo, 200),
        name: oneLine(run.name, 500),
        firstSeen: now.toISOString(),
      };
    }
  }

  return { next, fresh };
}
