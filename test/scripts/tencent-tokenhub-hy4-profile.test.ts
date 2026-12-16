import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

it.each(["hy4", "hy4-flash"])(
  "retains Tencent TokenHub %s in the installed cold catalog",
  async (modelId) => {
    await expectPublishedProfileDefaults({
      pluginDir: "tencent",
      pluginId: "tencent",
      installedProviders: ["tencent-tokenhub", "tencent-tokenplan"],
      provider: "tencent-tokenhub",
      profileFile: "model-profiles/tokenhub-hy4.yml",
      modelId,
      installedProfiles: {
        hy4: "openclaw/tencent-tokenhub-hy4",
        "hy4-flash": "openclaw/tencent-tokenhub-hy4",
      },
      alternate: "off",
      expectedDefaults: {
        "hy3-preview": undefined,
        hy3: undefined,
        hy4: "high",
        "hy4-flash": "high",
        "hy4-preview": undefined,
      },
    });
  },
);
