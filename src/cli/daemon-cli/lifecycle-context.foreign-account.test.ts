import { describe, expect, it } from "vitest";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { createGatewayLifecycleContext } from "./lifecycle-context.js";

const service = { readRuntime: async () => ({ status: "unknown" as const }) };
const command = (foreignServiceAccount?: string): GatewayServiceCommandConfig => ({
  programArguments: ["/usr/bin/openclaw", "gateway", "--port", "29171"],
  ...(foreignServiceAccount ? { foreignServiceAccount } : {}),
});

describe("gateway lifecycle context", () => {
  it("takes the probe port from a unit run by the same account", () => {
    const context = createGatewayLifecycleContext(service, {
      command: command(),
      env: { OPENCLAW_GATEWAY_PORT: "29172" },
      config: undefined,
    });
    expect(context.port).toBe(29171);
  });

  it("keeps the caller's own port when the unit runs as another account", () => {
    const context = createGatewayLifecycleContext(service, {
      command: command("alice"),
      env: { OPENCLAW_GATEWAY_PORT: "29172" },
      config: undefined,
    });
    expect(context.port).toBe(29172);
  });
});
