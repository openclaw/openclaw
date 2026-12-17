import { createExtensionVitestConfig } from "./vitest.extension-config.ts";
import { providerExtensionTestRoots } from "./vitest.extension-provider-paths.mjs";

export function createExtensionProvidersVitestConfig(
  env: Record<string, string | undefined> = process.env,
) {
  return createExtensionVitestConfig("providers", providerExtensionTestRoots, env);
}

export default createExtensionProvidersVitestConfig();
