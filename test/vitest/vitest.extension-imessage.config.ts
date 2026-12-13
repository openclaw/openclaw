import { createSingleChannelExtensionVitestConfig } from "./vitest.extension-config.ts";

export function createExtensionImessageVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createSingleChannelExtensionVitestConfig("imessage", env);
}

export default createExtensionImessageVitestConfig();
