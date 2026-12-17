import { expect, it } from "vitest";
import { resolveRunCensusTrigger } from "./run-census-trigger.js";

it("counts an automatically continued goal under heartbeat even on the user run lane", () => {
  expect(
    resolveRunCensusTrigger({
      trigger: "user",
      inputProvenance: { kind: "internal_system", sourceTool: "session_goal_continue" },
    }),
  ).toBe("heartbeat");
  expect(resolveRunCensusTrigger({ trigger: "user" })).toBe("chat");
});
