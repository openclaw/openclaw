import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it.each([
  ["grok-4.3", "xai-grok-4-3", "grok-4-3"],
  ["grok-4.7", "xai-grok-frontier", "grok-frontier"],
])(
  "keeps all seven xAI defaults public without publishing private origins for %s",
  async (modelId, name, file) => {
    await expectPublishedProfileDefaults({
      bundled: true,
      pluginDir: "xai",
      provider: "xai",
      modelId,
      profileId: `openclaw/${name}`,
      providerCatalogEntry: "./provider-discovery.ts",
      profileFile: `model-profiles/${file}.yml`,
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
  },
);
