import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { testWorkerDescriptor } from "../node-host/node-worker-supervisor.test-support.js";
import { parseWorkerLaunchPlan } from "./launch-descriptor.js";
import { parseWorkerLaunchPlan as parseLegacyPlan } from "./launch-descriptor.pre-prompt-context.test-support.js";

it("pins the pre-prompt-context parser code", () => {
  const source = readFileSync(
    new URL("./launch-descriptor.pre-prompt-context.test-support.ts", import.meta.url),
    "utf8",
  );
  const code = source.replace(/^[ \t]*\/\/[^\r\n]*(?:\r?\n|$)/gmu, "");
  expect(createHash("sha256").update(code).digest("hex")).toBe(
    "df52c5118d332a30549129f77b404342a08f415450ae406374cd59206e09e04c",
  );
});

it.each([
  { runtimeContext: [] },
  { inHistorySystemUpdates: false },
  { includeEmptySnapshots: false },
])("requires negotiated prompt context for new v4 assignment fields: %j", (context) => {
  const baseline = testWorkerDescriptor("/tmp/worker-workspace");
  expect(parseLegacyPlan(baseline)).toEqual(baseline);
  const candidate = {
    ...baseline,
    assignment: { ...baseline.assignment, ...context },
  };
  expect(parseWorkerLaunchPlan(candidate)).toEqual(candidate);
  expect(() => parseLegacyPlan(candidate)).toThrow("invalid worker launch descriptor");
});
