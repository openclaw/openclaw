import type { GatewayClient } from "../../../src/gateway/client.ts";
import { waitForPluginMutationAdmission } from "../../../src/shared/plugin-lifecycle-admission.js";

export async function disableWorkshopWhenIdle(client: {
  request: (...args: Parameters<GatewayClient["request"]>) => Promise<unknown>;
}): Promise<void> {
  await waitForPluginMutationAdmission(60_000, (remaining) =>
    client.request(
      "plugins.setEnabled",
      { pluginId: "skill-workshop", enabled: false },
      { timeoutMs: Math.min(20_000, remaining) },
    ),
  );
}
