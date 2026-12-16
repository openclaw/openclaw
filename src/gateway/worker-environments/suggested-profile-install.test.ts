import { describe, expect, it, vi } from "vitest";
import type { CloudWorkerProfileConfig } from "../../config/types.cloud-workers.js";
import { resolveSuggestedProfileInstall } from "./suggested-profile-install.js";

vi.mock("./node-bootstrap-dependencies.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./node-bootstrap-dependencies.js")>()),
  collectNodeBootstrapDependencyTargets: async () => [{ platform: "linux", arch: "x64" }],
}));

const profile: CloudWorkerProfileConfig = {
  provider: "crabbox",
  install: "bundle",
  settings: { provider: "hetzner", target: "linux", class: "tiny" },
};

describe("resolveSuggestedProfileInstall", () => {
  it.each([
    { target: { platform: "darwin", arch: "arm64" } },
    { target: { platform: "linux", arch: "arm64" } },
  ])("saves an npm install without a prepared runtime for $target", async ({ target }) => {
    await expect(resolveSuggestedProfileInstall(profile, target)).resolves.toEqual({
      ...profile,
      install: "npm",
    });
  });

  it.each([{ platform: "linux", arch: "x64" }, { platform: "linux" }])(
    "keeps the bundle install when the runtime is prepared for %j",
    async (target) => {
      await expect(resolveSuggestedProfileInstall(profile, target)).resolves.toBe(profile);
    },
  );

  it("leaves explicit installs and profiles without a node target unchanged", async () => {
    const npm = { ...profile, install: "npm" as const };
    await expect(resolveSuggestedProfileInstall(npm, { platform: "darwin" })).resolves.toBe(npm);
    await expect(resolveSuggestedProfileInstall(profile, undefined)).resolves.toBe(profile);
  });
});
