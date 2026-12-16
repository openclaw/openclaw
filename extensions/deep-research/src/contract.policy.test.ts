import { expectDefined } from "@openclaw/normalization-core";
import { applyGatewayToolPolicy } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { researchToolArgsSchema, researchToolDefinition } from "./contract.js";
import { parseValue } from "./validation.js";

function policy(actions?: readonly string[]): OpenClawConfig {
  return {
    tools: {
      gatewayPolicy: actions
        ? { allow: ["deep_research"], actions: { deep_research: [...actions] } }
        : { allow: ["deep_research"] },
    },
  };
}

describe("deep_research gateway tool policy", () => {
  it("admits the declared tool under an explicit action list and narrows the published actions", () => {
    // Reported failure: assembly threw
    // "Gateway tool policy requires deep_research to declare a top-level string action field."
    const [tool] = applyGatewayToolPolicy([researchToolDefinition], policy(["start", "status"]));
    const parameters = expectDefined(tool, "admitted deep_research tool").parameters;
    expect(parameters).toMatchObject({
      properties: { action: { type: "string", enum: ["start", "status"] } },
      required: ["action"],
    });
    expect(Value.Check(parameters, { action: "start" })).toBe(true);
    expect(Value.Check(parameters, { action: "result" })).toBe(false);
    expect(Value.Check(parameters, {})).toBe(false);
  });

  it("keeps the tool when every declared action is permitted", () => {
    const [tool] = applyGatewayToolPolicy(
      [researchToolDefinition],
      policy(["start", "status", "result", "resume", "cancel", "capabilities"]),
    );
    expect(tool?.name).toBe("deep_research");
  });

  it("withholds the tool when no declared action is permitted", () => {
    expect(applyGatewayToolPolicy([researchToolDefinition], policy(["unknown"]))).toEqual([]);
    expect(applyGatewayToolPolicy([researchToolDefinition], policy([]))).toEqual([]);
  });

  it("still rejects a missing action list during assembly", () => {
    expect(() => applyGatewayToolPolicy([researchToolDefinition], policy())).toThrow(
      "requires tools.gatewayPolicy.actions.deep_research",
    );
  });

  it("enforces strict per-action arguments at execution time", () => {
    expect(() =>
      parseValue(researchToolArgsSchema, {
        action: "start",
        idempotencyKey: "k",
        request: { question: "q" },
      }),
    ).not.toThrow();
    expect(() => parseValue(researchToolArgsSchema, { action: "start" })).toThrow(
      "Invalid research data",
    );
    expect(() => parseValue(researchToolArgsSchema, { action: "status" })).toThrow(
      "Invalid research data",
    );
    expect(() =>
      parseValue(researchToolArgsSchema, { action: "status", jobId: "j" }),
    ).not.toThrow();
    expect(() => parseValue(researchToolArgsSchema, { action: "capabilities" })).not.toThrow();
    expect(() =>
      parseValue(researchToolArgsSchema, { action: "capabilities", jobId: "j" }),
    ).toThrow("Invalid research data");
  });
});
