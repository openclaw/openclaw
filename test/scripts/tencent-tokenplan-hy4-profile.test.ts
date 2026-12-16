import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it.each(["hy4", "hy4-flash"])(
  "retains Tencent TokenPlan %s in the installed cold catalog",
  async (modelId) => {
    await expectPublishedProfileDefaults({
      pluginDir: "tencent",
      pluginId: "tencent",
      installedProviders: ["tencent-tokenhub", "tencent-tokenplan"],
      provider: "tencent-tokenplan",
      profileFile: "model-profiles/tokenplan-hy4.yml",
      modelId,
      installedProfiles: {
        hy4: "openclaw/tencent-tokenplan-hy4",
        "hy4-flash": "openclaw/tencent-tokenplan-hy4",
      },
      alternate: "off",
      expectedDefaults: {
        hy3: undefined,
        hy4: "high",
        "hy4-flash": "high",
        "hy4-preview": undefined,
      },
    });
  },
);
