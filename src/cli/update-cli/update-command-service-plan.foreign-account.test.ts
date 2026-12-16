import { describe, expect, it } from "vitest";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { resolveUpdatedGatewayRestartPort } from "./update-command-service-plan.js";

const command = (foreignServiceAccount?: string): GatewayServiceCommandConfig => ({
  programArguments: ["/usr/bin/openclaw", "gateway", "--port", "29171"],
  ...(foreignServiceAccount ? { foreignServiceAccount } : {}),
});

describe("resolveUpdatedGatewayRestartPort", () => {
  it("uses the port in a same-account service command", async () => {
    await expect(
      resolveUpdatedGatewayRestartPort({
        config: {},
        serviceEnv: { OPENCLAW_GATEWAY_PORT: "29172" },
        serviceCommand: command(),
      }),
    ).resolves.toBe(29171);
  });

  it("ignores the port of a service command that runs as another account", async () => {
    await expect(
      resolveUpdatedGatewayRestartPort({
        config: {},
        serviceEnv: { OPENCLAW_GATEWAY_PORT: "29172" },
        serviceCommand: command("alice"),
      }),
    ).resolves.toBe(29172);
  });
});
