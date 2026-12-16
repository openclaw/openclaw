import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it("publishes Particle-1 high without private provenance and restores its official install", async () => {
  await expectPublishedProfileDefaults({
    pluginDir: "particle",
    provider: "particle",
    providerCatalogEntry: null,
    installedProfiles: { "particle-ai/particle-1": "openclaw/particle-1" },
    alternate: "off",
    profileFile: "model-profiles/particle-1.yml",
    modelId: "particle-ai/particle-1",
    expectedDefaults: { "particle-ai/particle-1": "high" },
  });
});
