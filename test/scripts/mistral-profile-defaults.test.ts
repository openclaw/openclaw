import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it.each([
  ["mistral-5-flash", "mistral-5"],
  ["mistral-5-0-flash", "mistral-5"],
  ["mistral-5-nano", "mistral-5"],
  ["mistral-5-0-nano", "mistral-5"],
  ["mistral-large-latest", "large-4"],
  ["mistral-large-4", "large-4"],
  ["mistral-large-4-0", "large-4"],
  ["mistral-medium-3-5", "medium-3-5"],
  ["mistral-small-latest", "small-4"],
  ["mistral-small-2603", "small-4"],
  ["zai-glm-5-3", "zai-glm-5-3"],
  ["zai-glm-5-3-flash", "zai-glm-5-3"],
])("keeps %s in published metadata and the installed cold catalog", async (modelId, profile) => {
  await expectPublishedProfileDefaults({
    pluginDir: "mistral",
    provider: "mistral",
    providerCatalogEntry: null,
    installedProfiles: {
      "mistral-5-flash": "openclaw/mistral-5",
      "mistral-5-0-flash": "openclaw/mistral-5",
      "mistral-5-nano": "openclaw/mistral-5",
      "mistral-5-0-nano": "openclaw/mistral-5",
      "mistral-large-latest": "openclaw/mistral-large-4",
      "mistral-large-4": "openclaw/mistral-large-4",
      "mistral-large-4-0": "openclaw/mistral-large-4",
      "mistral-medium-3-5": "openclaw/mistral-medium-3-5",
      "mistral-small-latest": "openclaw/mistral-small-4",
      "mistral-small-2603": "openclaw/mistral-small-4",
      "zai-glm-5-3": "openclaw/mistral-zai-glm-5-3",
      "zai-glm-5-3-flash": "openclaw/mistral-zai-glm-5-3",
    },
    alternate:
      profile === "large-4" || profile === "zai-glm-5-3" || profile === "mistral-5"
        ? "low"
        : "high",
    profileFile: `model-profiles/${profile}.yml`,
    modelId,
    expectedDefaults: {
      "codestral-latest": undefined,
      "devstral-medium-latest": undefined,
      "mistral-5-flash": "high",
      "mistral-5-0-flash": "high",
      "mistral-5-nano": "high",
      "mistral-5-0-nano": "high",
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
