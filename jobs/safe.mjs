// Small shared safety helpers for the automation jobs.
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

export const MAX_JSON_BYTES = 1024 * 1024;
export const MAX_API_BYTES = 4 * 1024 * 1024;
export const MAX_RESPONSE_MS = 30_000;

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function createError(message, code = "") {
  const error = new Error(redact(message));
  if (code) error.code = code;
  return error;
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidRepoName(value) {
  if (typeof value !== "string" || value.length < 3 || value.length > 200) return false;
  if (!REPO_RE.test(value)) return false;
  const parts = value.split("/");
  return parts.every((part) => part !== "." && part !== ".." && part.length <= 100);
}

export function validateRepoName(value) {
  if (!isValidRepoName(value)) throw createError("invalid repository name", "ARG");
  return value;
}

export function redact(value) {
  let text = String(value ?? "");
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    const secret = process.env[key];
    if (secret && secret.length >= 4) text = text.split(secret).join("[redacted]");
  }
  return text.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{4,}|github_pat_[A-Za-z0-9_]{4,})\b/g, "[redacted]");
}

export function oneLine(value, limit = 400) {
  let text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > limit) text = text.slice(0, Math.max(0, limit - 3)).trimEnd() + "...";
  return text;
}

export function safeMessage(value, limit = 400) {
  return oneLine(redact(value), limit);
}

export function describeError(error, fallback = "unknown error") {
  if (error && typeof error.message === "string") {
    return safeMessage(error.message, 500) || fallback;
  }
  if (typeof error === "string") return safeMessage(error, 500) || fallback;
  return fallback;
}

export function fatal(error) {
  console.error(`Error: ${describeError(error)}`);
  process.exitCode = 1;
}

export function escapeCommand(value) {
  return redact(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

export function mdCell(value, limit = 300) {
  return safeMessage(value, limit).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

export function isValidGithubUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname === "github.com";
  } catch {
    return false;
  }
}

export async function writeFileAtomic(file, text) {
  const target = path.resolve(file);
  const folder = path.dirname(target);
  let handle = null;
  let tempPath = "";
  try {
    await mkdir(folder, { recursive: true });
    tempPath = path.join(
      folder,
      `.${path.basename(target)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`
    );
    handle = await open(tempPath, "wx", 0o644);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, target);
    tempPath = "";
  } catch {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors while cleaning up.
      }
    }
    if (tempPath) {
      try {
        await unlink(tempPath);
      } catch {
        // Ignore unlink errors while cleaning up.
      }
    }
    throw createError("could not write output file", "IO");
  }
}

export async function fetchJsonResponse(url, options = {}, maxBytes = MAX_API_BYTES) {
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(MAX_RESPONSE_MS)
      : undefined;
  let res;
  try {
    res = await fetch(url, { ...options, signal });
  } catch (error) {
    if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw createError("GitHub API request timed out", "TIMEOUT");
    }
    throw createError("GitHub API request failed", "NETWORK");
  }
  return res;
}

export async function readJsonResponse(res, maxBytes = MAX_API_BYTES) {
  if (!res || typeof res !== "object") throw createError("GitHub API response is invalid", "DATA");
  let text = "";
  try {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || typeof value.byteLength !== "number") {
          throw createError("GitHub API response body is invalid", "DATA");
        }
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors.
          }
          throw createError("GitHub API response is too large", "DATA");
        }
        chunks.push(Buffer.from(value));
      }
      text = Buffer.concat(chunks).toString("utf8");
    } else if (typeof res.text === "function") {
      text = await res.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw createError("GitHub API response is too large", "DATA");
      }
    } else if (typeof res.json === "function") {
      const data = await res.json();
      text = JSON.stringify(data);
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw createError("GitHub API response is too large", "DATA");
      }
    } else {
      throw createError("GitHub API response body is invalid", "DATA");
    }
  } catch (error) {
    if (error && typeof error.message === "string" && error.message.startsWith("GitHub API")) {
      throw error;
    }
    if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw createError("GitHub API request timed out", "TIMEOUT");
    }
    throw createError("GitHub API request failed", "NETWORK");
  }
  if (!text || !text.trim()) throw createError("GitHub API returned an empty response", "DATA");
  try {
    return JSON.parse(text);
  } catch {
    throw createError("GitHub API returned invalid JSON", "DATA");
  }
}
