// Turns one GitHub event into work.
// GitHub sends the event name in GITHUB_EVENT_NAME and the event data in the
// file at GITHUB_EVENT_PATH. Read the data, pick a handler, run it.

import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";

const eventName = process.env.GITHUB_EVENT_NAME || "manual";
const eventPath = process.env.GITHUB_EVENT_PATH;

function eventData() {
  if (!eventPath) return {};
  try {
    return JSON.parse(readFileSync(eventPath, "utf8"));
  } catch {
    return {};
  }
}

// One entry per event. The key is the event name, or "name.action" to match
// a single action of that event.
// Add the real work inside each handler. Return a short line for the run log.
const handlers = {
  push: (d) =>
    `Push to ${d.ref || "unknown"}: ${(d.commits || []).length} commit(s) by ${
      d.pusher?.name || "unknown"
    }`,

  "pull_request.opened": (d) =>
    `Pull request #${d.number} opened: ${d.pull_request?.title || ""}`,

  "pull_request.synchronize": (d) =>
    `Pull request #${d.number} got new commits`,

  "issues.opened": (d) => `Issue #${d.issue?.number} opened: ${d.issue?.title || ""}`,

  "issue_comment.created": (d) => {
    const body = process.env.COMMENT_BODY ?? d.comment?.body ?? "";
    return `New comment on #${d.issue?.number}: ${String(body)
      .replace(/[\r\n]+/g, " ")
      .slice(0, 80)}`;
  },

  "release.published": (d) =>
    `Release ${d.release?.tag_name || ""} published`,

  // Fired by another system with a POST to the repository dispatch address.
  repository_dispatch: (d) =>
    `Outside event "${d.event_type || "unknown"}": ${JSON.stringify(
      d.client_payload || {}
    ).slice(0, 120)}`,

  // The "Run workflow" button, or a local test.
  workflow_dispatch: (d) => `Manual run: ${JSON.stringify(d.inputs || {})}`,
};

function pick(name, data) {
  const action = data.action ? `${name}.${data.action}` : null;
  return (action && handlers[action]) || handlers[name] || null;
}

const data = eventData();
const handler = pick(eventName, data);
const line = handler
  ? handler(data)
  : `No handler for "${eventName}"${
      data.action ? ` (action "${data.action}")` : ""
    }. Nothing to do.`;

console.log(line);

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    `### Event: ${eventName}${data.action ? ` / ${data.action}` : ""}\n\n- ${line}\n`
  );
}
