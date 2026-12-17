import { it } from "vitest";
import { expectPublishedProfileDefaults } from "./model-profile-publication.test-support.js";

const installedProviders = ["tencent-tokenhub", "tencent-tokenplan"] as const;
const routes = installedProviders.flatMap((provider) =>
  ["hy4", "hy4-flash"].map((modelId) => ({ provider, modelId })),
);

it.each(routes)(
  "retains $provider/$modelId in the installed cold catalog",
  async ({ provider, modelId }) => {
    const tokenHub = provider === "tencent-tokenhub";
    const profile = tokenHub ? "openclaw/tencent-tokenhub-hy4" : "openclaw/tencent-tokenplan-hy4";
    await expectPublishedProfileDefaults({
      pluginDir: "tencent",
      pluginId: "tencent",
      installedProviders,
      provider,
      profileFile: tokenHub
        ? "model-profiles/tokenhub-hy4.yml"
        : "model-profiles/tokenplan-hy4.yml",
      modelId,
      installedProfiles: { hy4: profile, "hy4-flash": profile },
      alternate: "off",
      expectedDefaults: {
        ...(tokenHub ? { "hy3-preview": undefined } : {}),
        hy3: undefined,
        hy4: "high",
        "hy4-flash": "high",
        "hy4-preview": undefined,
      },
    });
  },
);
