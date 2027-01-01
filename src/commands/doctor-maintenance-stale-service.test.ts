import { describe, expect, it } from "vitest";
import { doctorGatewayMaintenanceError } from "./doctor-maintenance-stale-service.js";

describe("doctorGatewayMaintenanceError", () => {
  const baseEnv = {
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_CONTAINER_HINT: undefined,
  };

  it.each([
    [
      "unselected profile",
      {},
      "Run openclaw gateway status --deep; resolve the reported failure, then openclaw doctor --fix and openclaw gateway restart.",
    ],
    [
      "selected default profile",
      { OPENCLAW_PROFILE: "default" },
      "Run openclaw --profile default gateway status --deep; resolve the reported failure, then openclaw --profile default doctor --fix and openclaw --profile default gateway restart.",
    ],
    [
      "selected work profile",
      { OPENCLAW_PROFILE: "work" },
      "Run openclaw --profile work gateway status --deep; resolve the reported failure, then openclaw --profile work doctor --fix and openclaw --profile work gateway restart.",
    ],
    [
      "container hint",
      { OPENCLAW_CONTAINER_HINT: "demo" },
      "Run openclaw --container demo gateway status --deep; resolve the reported failure, then openclaw --container demo doctor --fix and openclaw --container demo gateway restart.",
    ],
  ])("keeps the CLI context in the recovery command (%s)", (_label, extraEnv, expected) => {
    const error = doctorGatewayMaintenanceError({
      env: { ...baseEnv, ...extraEnv },
      phase: "gateway-stop",
      code: "stale-gateway-service-unverified",
      detail: "Gateway ownership is unverified.",
    });
    expect(error.message).toContain(expected);
    expect(error.failureFacts.some((fact) => fact.message === expected)).toBe(true);
  });
});
