import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it("keeps the seven xAI defaults in the public catalog without publishing private origins", async () => {
  await expectPublishedProfileDefaults({
    bundled: true,
    pluginDir: "xai",
    provider: "xai",
    modelId: "grok-4.3",
    profileId: "openclaw/xai-grok-4-3",
    providerCatalogEntry: "./provider-discovery.ts",
    profileFile: "model-profiles/grok-4-3.yml",
    expectedDefaults: {
      "grok-4.7": "high",
      "grok-4.6": "high",
      "grok-4.5": "high",
      "grok-build-0.1": "off",
      "grok-4.3": "low",
      "grok-4.20-0309-reasoning": "off",
      "grok-4.20-0309-non-reasoning": undefined,
    },
  });
});
