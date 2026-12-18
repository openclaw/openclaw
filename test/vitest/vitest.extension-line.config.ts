import { createSingleChannelExtensionVitestConfig } from "./vitest.extension-config.ts";

export function createExtensionLineVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createSingleChannelExtensionVitestConfig("line", env);
}

export default createExtensionLineVitestConfig();
