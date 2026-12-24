import { expect, it } from "vitest";
import { VERSION } from "../version.js";
import { selectEarlierPluginWarnings } from "./update-run-plugin-warning.js";
import { createUpdateRunRecordFixture } from "./update-run-record.test-support.js";

const detail = "Plugin alpha did not load after the update.";
const serving = createUpdateRunRecordFixture("serving", {
  status: "succeeded",
  after: { version: VERSION },
  steps: [
    { step: "warning:plugin-not-loaded:alpha", status: "completed", detail },
    { step: "warning:plugin-not-loaded:beta", status: "skipped", detail: "The plugin loaded." },
  ],
});

it.each([
  { name: "already-current update", attempt: { status: "skipped" }, expected: [detail] },
  { name: "failed update", attempt: { status: "failed" }, expected: [detail] },
  {
    name: "standalone repair",
    attempt: {
      status: "succeeded",
      after: { version: VERSION },
      steps: [{ step: "repairing", status: "completed" }],
    },
    expected: [detail],
  },
  {
    name: "successful update",
    attempt: { status: "succeeded", after: { version: VERSION } },
    expected: [],
  },
] as const)("projects unresolved plugin warnings after a newer $name", ({ attempt, expected }) => {
  const latest = createUpdateRunRecordFixture("latest", {
    ...attempt,
    steps: "steps" in attempt ? [...attempt.steps] : [],
  });

  expect(selectEarlierPluginWarnings([latest, serving], "latest")).toEqual(expected);
});

it("does not repeat warnings when a dry run is newer than the displayed update", () => {
  const preview = createUpdateRunRecordFixture("preview", {
    status: "skipped",
    reason: "dry-run",
    before: { version: VERSION },
  });

  expect(selectEarlierPluginWarnings([preview, serving], "serving")).toEqual([]);
});

it("ignores warnings of another release", () => {
  const other = { ...serving, after: { version: "0.0.1" } };

  expect(selectEarlierPluginWarnings([other], "latest")).toEqual([]);
});
