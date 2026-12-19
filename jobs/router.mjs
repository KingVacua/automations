// Turns one GitHub event into work.
// GitHub sends the event name in GITHUB_EVENT_NAME and the event data in the
// file at GITHUB_EVENT_PATH. Read the data, pick a handler, run it.

import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import {
  MAX_JSON_BYTES,
  createError,
  describeError,
  isRecord,
  oneLine,
  safeMessage,
} from "./safe.mjs";

const hasEventPath = Object.prototype.hasOwnProperty.call(process.env, "GITHUB_EVENT_PATH");
const eventPath = process.env.GITHUB_EVENT_PATH;
const rawEventName = process.env.GITHUB_EVENT_NAME;

function validName(value, kind) {
  if (typeof value !== "string" || !value || value.length > 64 || !/^[a-z][a-z0-9_]*$/.test(value)) {
    throw createError(`${kind} name is invalid`, "ARG");
  }
  return value;
}

function eventData(eventName) {
  if (!hasEventPath) {
    if (eventName === "manual" || eventName === "workflow_dispatch") return {};
    throw createError("event data is missing", "DATA");
  }
  if (typeof eventPath !== "string" || !eventPath.trim()) {
    throw createError("event data path is missing", "DATA");
  }
  let text;
  try {
    text = readFileSync(eventPath, "utf8");
  } catch {
    throw createError("event data cannot be read", "DATA");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_JSON_BYTES) {
    throw createError("event data is too large", "DATA");
  }
  if (!text.trim()) throw createError("event data is empty", "DATA");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw createError("event data is invalid JSON", "DATA");
  }
  if (!isRecord(data)) throw createError("event data must be an object", "DATA");
  return data;
}

function objField(data, key) {
  const value = data[key];
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw createError("event data is invalid", "DATA");
  return value;
}

function listField(data, key) {
  const value = data[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw createError("event data is invalid", "DATA");
  return value;
}

function text(value, limit = 300) {
  return safeMessage(value ?? "", limit);
}

// One entry per event. The key is the event name, or "name.action" to match
// a single action of that event.
// Add the real work inside each handler. Return a short line for the run log.
const handlers = {
  push: (d) => {
    const commits = listField(d, "commits");
    const pusher = objField(d, "pusher");
    return `Push to ${text(d.ref || "unknown", 160)}: ${commits.length} commit(s) by ${text(
      pusher.name || "unknown",
      80
    )}`;
  },

  "pull_request.opened": (d) =>
    `Pull request #${text(d.number, 40)} opened: ${text(objField(d, "pull_request").title, 200)}`,

  "pull_request.synchronize": (d) =>
    `Pull request #${text(d.number, 40)} got new commits`,

  "issues.opened": (d) =>
    `Issue #${text(objField(d, "issue").number, 40)} opened: ${text(
      objField(d, "issue").title,
      200
    )}`,

  "issue_comment.created": (d) => {
    const body = process.env.COMMENT_BODY ?? objField(d, "comment").body ?? "";
    if (typeof body !== "string") throw createError("event data is invalid", "DATA");
    return `New comment on #${text(objField(d, "issue").number, 40)}: ${text(
      body.replace(/[\r\n]+/g, " "),
      80
    )}`;
  },

  "release.published": (d) =>
    `Release ${text(objField(d, "release").tag_name, 120)} published`,

  // Fired by another system with a POST to the repository dispatch address.
  repository_dispatch: (d) => {
    const payload = d.client_payload === undefined ? {} : d.client_payload;
    if (!isRecord(payload)) throw createError("event data is invalid", "DATA");
    return `Outside event "${text(d.event_type || "unknown", 80)}": ${text(
      JSON.stringify(payload),
      120
    )}`;
  },

  // The "Run workflow" button, or a local test.
  workflow_dispatch: (d) => {
    const inputs = d.inputs === undefined ? {} : d.inputs;
    if (!isRecord(inputs)) throw createError("event data is invalid", "DATA");
    return `Manual run: ${text(JSON.stringify(inputs), 300)}`;
  },

  manual: (d) => handlers.workflow_dispatch(d),
};

function pick(name, data) {
  const action = data.action ? `${name}.${data.action}` : null;
  const match = (action && Object.prototype.hasOwnProperty.call(handlers, action) && handlers[action]) ||
    (Object.prototype.hasOwnProperty.call(handlers, name) && handlers[name]);
  return match || null;
}

async function main() {
  if (process.argv.length > 2) throw createError("router takes no arguments", "ARG");

  let eventName;
  if (rawEventName === undefined) {
    if (hasEventPath) throw createError("event name is missing", "ARG");
    eventName = "manual";
  } else {
    eventName = validName(rawEventName, "event");
  }
  const data = eventData(eventName);
  let action = "";
  if (data.action !== undefined && data.action !== null && data.action !== "") {
    action = validName(data.action, "event action");
  }

  const handler = pick(eventName, data);
  const rawLine = handler
    ? handler(data)
    : `No handler for "${eventName}"${action ? ` (action "${action}")` : ""}. Nothing to do.`;
  const line = oneLine(rawLine, 1000) || "(empty output)";

  console.log(line);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = `### Event: ${eventName}${action ? ` / ${action}` : ""}\n\n- ${line}\n`;
    try {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
    } catch {
      throw createError("step summary cannot be written", "IO");
    }
  }
}

main().catch((error) => {
  console.error(`Error: ${describeError(error)}`);
  process.exitCode = 1;
});
