import { describe, expect, it } from "vitest";
import type { CloudWorkerProfileConfig } from "../../config/types.cloud-workers.js";
import { resolveSuggestedProfileInstall } from "./suggested-profile-install.js";

const otherPlatform = process.platform === "linux" ? "win32" : "linux";
const profile: CloudWorkerProfileConfig = {
  provider: "crabbox",
  install: "bundle",
  settings: { provider: "hetzner", target: otherPlatform, class: "tiny" },
};

describe("resolveSuggestedProfileInstall", () => {
  it("saves an npm install when the Gateway has no prepared runtime for the worker platform", async () => {
    await expect(
      resolveSuggestedProfileInstall({ profile, nodeRuntimeTarget: { platform: otherPlatform } }),
    ).resolves.toEqual({ ...profile, install: "npm" });
  });

  it("keeps the bundle install when the Gateway can build the worker runtime", async () => {
    await expect(
      resolveSuggestedProfileInstall({
        profile,
        nodeRuntimeTarget: { platform: process.platform },
      }),
    ).resolves.toBe(profile);
  });

  it("leaves explicit installs and suggestions without a node target unchanged", async () => {
    const npm = { ...profile, install: "npm" as const };
    await expect(
      resolveSuggestedProfileInstall({
        profile: npm,
        nodeRuntimeTarget: { platform: otherPlatform },
      }),
    ).resolves.toBe(npm);
    await expect(resolveSuggestedProfileInstall({ profile })).resolves.toBe(profile);
  });
});
