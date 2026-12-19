// Preload for CLI tests. Reads a scenario from MOCK_FETCH_FILE and records calls.
import { readFileSync, writeFileSync } from "node:fs";
import { createFetch } from "./mock-fetch-core.mjs";

const scenarioPath = process.env.MOCK_FETCH_FILE;
if (scenarioPath) {
  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
  const mock = createFetch(scenario);
  globalThis.fetch = mock.fetch;
  if (scenario.log) {
    process.on("exit", () => {
      try {
        writeFileSync(scenario.log, JSON.stringify(mock.calls), "utf8");
      } catch {
        // A log write failure must not hide the test result.
      }
    });
  }
}
