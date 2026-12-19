import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildAgentHarnessSupportContext } from "./support.js";

it("asks provider policy with the API the user configured, not an assumed one", () => {
  const config: OpenClawConfig = {
    models: {
      providers: {
        mistral: { baseUrl: "https://api.mistral.ai/v1", apiKey: "synthetic-key", models: [] },
      },
    },
  };
  const context = buildAgentHarnessSupportContext({
    provider: "mistral",
    modelId: "mistral-large-latest",
    requestedRuntime: "acp-vibe",
    config,
  });
  expect(context.modelProvider?.runtimePolicy?.compatibleIds).toContain("acp-vibe");
});
