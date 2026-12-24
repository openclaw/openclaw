import { expect, it } from "vitest";
import { selectEarlierPluginWarnings } from "./update-run-plugin-warning.js";
import { createUpdateRunRecordFixture } from "./update-run-record.test-support.js";

const detail = "Plugin alpha did not load after the update.";
const serving = createUpdateRunRecordFixture("serving", {
  status: "succeeded",
  after: { version: "2026.12.21" },
  steps: [
    { step: "warning:plugin-not-loaded:alpha", status: "completed", detail },
    { step: "warning:plugin-not-loaded:beta", status: "skipped", detail: "The plugin loaded." },
  ],
});

it.each([
  { name: "already current", status: "skipped", version: "2026.12.21", expected: [detail] },
  { name: "failed", status: "failed", version: "2026.12.21", expected: [detail] },
  { name: "succeeded", status: "succeeded", version: "2026.12.21", expected: [] },
  { name: "started from another version", status: "skipped", version: "2026.12.20", expected: [] },
] as const)("keeps unresolved plugin warnings visible after a $name attempt", (attempt) => {
  const latest = createUpdateRunRecordFixture("latest", {
    status: attempt.status,
    before: { version: attempt.version },
  });

  expect(selectEarlierPluginWarnings([latest, serving])).toEqual(attempt.expected);
});

it("leaves the serving update's own warnings to its own record", () => {
  expect(selectEarlierPluginWarnings([serving])).toEqual([]);
});
