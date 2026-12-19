import { expect, it } from "vitest";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";

it("checks searchable bus traces without emitting arguments", async () => {
  const result = await runLoadedScenarioFlow("qa-bus-tool-trace-visibility");
  expect(result).toMatchObject({ status: "pass", steps: [{ status: "pass" }] });
  expect(JSON.stringify(result)).not.toMatch(/qa-secret-token|pwd/);
});
