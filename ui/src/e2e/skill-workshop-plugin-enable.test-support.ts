import type { GatewayClient } from "../../../src/gateway/client.ts";
import { waitForPluginMutationAdmission } from "../lib/plugins/mutation-admission.ts";

export async function disableWorkshopWhenIdle(client: {
  request: (...args: Parameters<GatewayClient["request"]>) => Promise<unknown>;
}): Promise<void> {
  await waitForPluginMutationAdmission((remaining) =>
    client.request(
      "plugins.setEnabled",
      { pluginId: "skill-workshop", enabled: false },
      { timeoutMs: Math.min(20_000, remaining) },
    ),
  );
}
