import { mobile } from "@e2e-dev/mobile";
import type { E2EConfig } from "e2e";
import { bundleId } from "./support/launch.ts";

const { OC_PLATFORM: platform, OC_DEVICE: device, OC_BUILD: appPath } = process.env;
if ((platform !== "android" && platform !== "ios") || !device || !appPath) {
  throw new Error("Use run.ts with a dedicated simulator or emulator and its debug build.");
}

export default {
  projectId: "openclaw.mobile.chat",
  tests: "chat.e2e.ts",
  workers: 1,
  retries: 0,
  video: "off",
  trace: "off",
  secrets: { setup: undefined, buildPath: appPath },
  timeout: 300_000,
  actionTimeout: 45_000,
  assertionTimeout: 30_000,
  targets: [
    {
      name: platform,
      engine: mobile({ platform, device }),
      app: { appPath, bundleId: bundleId[platform] },
    },
  ],
} satisfies E2EConfig;
