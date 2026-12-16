import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it("keeps Medium's default in published metadata and the installed cold catalog", async () => {
  await expectPublishedProfileDefaults({
    pluginDir: "mistral",
    provider: "mistral",
    providerCatalogEntry: null,
    installedProfiles: { "mistral-medium-3-5": "openclaw/mistral-medium-3-5" },
    alternate: "high",
    profileFile: "model-profiles/medium-3-5.yml",
    modelId: "mistral-medium-3-5",
    expectedDefaults: {
      "codestral-latest": undefined,
      "devstral-medium-latest": undefined,
      "mistral-large-latest": "high",
      "mistral-large-4": "high",
      "mistral-large-4-0": "high",
      "mistral-medium-2508": undefined,
      "mistral-medium-3-5": "off",
      "mistral-small-latest": "off",
      "mistral-small-2603": "off",
      "ministral-3b-latest": undefined,
      "ministral-3b-2512": undefined,
      "ministral-8b-latest": undefined,
      "ministral-8b-2512": undefined,
      "ministral-14b-latest": undefined,
      "ministral-14b-2512": undefined,
      "zai-glm-5-4": undefined,
      "zai-glm-5-3": "high",
      "zai-glm-5-3-flash": "high",
      "deepseek-v4-1-flash-1017": undefined,
    },
  });
});
