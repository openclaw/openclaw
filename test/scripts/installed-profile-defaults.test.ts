import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it("retains the published DeepSeek Flash default in an installed cold catalog", async () => {
  await expectPublishedProfileDefaults({
    pluginDir: "deepseek",
    provider: "deepseek",
    modelId: "deepseek-v4-flash",
    profileFile: "model-profiles/v4-flash.yml",
    installedProfiles: {
      "deepseek-v4-flash": "openclaw/deepseek-v4-flash",
      "deepseek-v4-pro": "openclaw/deepseek-v4-pro",
      "deepseek-v4-flash-vision-exp": "openclaw/deepseek-v4-flash-vision-exp",
      "deepseek-flash": "openclaw/deepseek-flash",
    },
    alternate: "low",
    expectedDefaults: {
      "deepseek-v4-flash": "high",
      "deepseek-v4-pro": "high",
      "deepseek-v4-flash-vision-exp": "high",
      "deepseek-flash": "high",
    },
  });
});
